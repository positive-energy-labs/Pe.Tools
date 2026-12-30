using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using PeSdk.Public.Identity;
using PeSdk.Public.Operations;
using PeSdk.Public.Ui;
using PeSdk.Public.Wire;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class ReviewedStepChainProofTests {
    [Test]
    public void A_second_write_chains_on_the_basis_the_first_returned(UIApplication ui) {
        using var scoped = new ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            tracker.SyncWithUiApplication(ui);
            var info = document.ProjectInformation.Id.Value();
            var members = new Pe.Shared.HostContracts.Run.CsMemberRegistry();
            var apply = members.Add(Pe.App.Host.ParameterBridgeOps.Apply, requiresVia: true).Descriptor.MemberId;
            var detail = members.Add(Pe.App.Host.ParameterBridgeOps.Plan, requiresVia: true).Descriptor.MemberId;
            using var queue = new InlineRevitTaskQueue(ui);
            var serializer = JsonSerializer.Create(RevitDataJson.Wire);

            (ParameterTarget? Current, DocumentBasisRef? After) Run(
                string op, DocumentBasisRef reviewed, ParameterValueApplyRequest request, string? expectedRefusalCode = null) {
                var metadataJson = new JObject {
                    ["via"] = "test-reviewed-chain",
                    ["key"] = reviewed.Key,
                    ["changeRevision"] = reviewed.Revision,
                    ["source"] = reviewed.Source
                }.ToString(Formatting.None);
                var tracked = tracker.TryGet(document);
                var expectedFence = tracked?.Fence;
                var context = new PeBasicOperationContext(
                    Guid.NewGuid().ToString("D"),
                    "pe.run",
                    JsonConvert.SerializeObject(new { member = op, input = request, mode = op == apply ? "commit" : "read" }, RevitDataJson.Wire),
                    expectedFence,
                    CancellationToken.None,
                    metadataJson);
                var reply = new Pe.Revit.Scripting.Run.PeRunDispatcher(new Pe.Revit.Scripting.Transport.ScriptingBridgeMessageHandler(() => ui).ExecutionService, members, queue, tracker).ExecuteAsync(context);
                Assert.That(reply.IsCompleted, Is.True);
                var outcome = reply.GetAwaiter().GetResult();
                var diagnostic = $"{op} returned verdict={outcome.Verdict}, code={outcome.Error?.Code}, message={outcome.Error?.Message}";
                if (outcome.Verdict != OpVerdict.Committed) TestContext.WriteLine(diagnostic);
                var expectedVerdict = expectedRefusalCode is null ? OpVerdict.Committed : OpVerdict.Rejected;
                Assert.That((outcome.Verdict, outcome.Error?.Code), Is.EqualTo((expectedVerdict, expectedRefusalCode)), diagnostic);
                if (expectedRefusalCode is not null) return default;

                var data = JObject.Parse(outcome.ResultJson!)["result"]!.ToObject<ParameterValueApplyData>(serializer)!;
                var edit = data.Results.Single();
                Assert.That(edit.Ok, Is.True, $"{op} edit failed ({edit.Code}): {edit.Error}");
                var after = outcome.MetadataJson is null
                    ? null
                    : JObject.Parse(outcome.MetadataJson)["nativeEvidence"]?["after"]?.ToObject<DocumentBasisRef>(serializer);
                return (edit.Current, after);
            }

            ParameterTarget Review(DocumentBasisRef reviewed, string value) {
                var dry = Run(detail, reviewed, new([new(info, ParameterName: "Client Name", Value: value)]));
                Assert.That(dry.Current, Is.Not.Null, "The detail read must return evidence for the write.");
                return dry.Current!;
            }

            ParameterValueApplyRequest Write(ParameterTarget current, string value) =>
                new([new(info, ParameterId: current.ParameterId, Value: value, Expected: current)]);

            var sealedBasis = tracker.CaptureBasis(document)!.ToWire();
            var first = Run(apply, sealedBasis, Write(Review(sealedBasis, "First"), "First"));
            var afterFirst = tracker.CaptureBasis(document)!.ToWire();
            Assert.Multiple(() => {
                Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("First"));
                Assert.That(first.After, Is.EqualTo(afterFirst), "The step reports the basis it left, read in its own API turn.");
                Assert.That(afterFirst.Revision, Is.GreaterThan(sealedBasis.Revision), "A committed write moves the SDK revision.");
            });

            var reviewed = Review(first.After!, "Second");
            _ = Run(apply, sealedBasis, Write(reviewed, "Second"), expectedRefusalCode: PeErrorCodes.DocFenceMismatch);

            var second = Run(apply, first.After!, Write(reviewed, "Second"));
            Assert.Multiple(() => {
                Assert.That(second.After, Is.EqualTo(tracker.CaptureBasis(document)!.ToWire()));
                Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("Second"));
            });

            _ = Run(apply, second.After! with { Source = "other-source" }, Write(Review(second.After!, "Third"), "Third"),
                expectedRefusalCode: PeErrorCodes.DocFenceMismatch);

            var third = Review(second.After!, "Third");
            using (var foreign = new Transaction(document, "foreign edit")) {
                _ = foreign.Start();
                document.ProjectInformation.ClientName = "Foreign";
                _ = foreign.Commit();
            }
            _ = Run(apply, second.After!, Write(third, "Third"), expectedRefusalCode: PeErrorCodes.DocFenceMismatch);
            Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("Foreign"));
        } finally {
            document.Close(false);
        }
    }
}
