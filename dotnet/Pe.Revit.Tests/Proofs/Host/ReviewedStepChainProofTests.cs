using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Operations;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Operations;
using Pe.Revit.Public.Ui;
using Pe.Revit.Public.Wire;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using System.Text.Json.Nodes;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class ReviewedStepChainProofTests {
    private static IReadOnlyDictionary<string, Op> _ops = null!;

    [OneTimeSetUp]
    public void RegisterOps() {
        _ops = OpRegistry.Read([typeof(Pe.App.Host.ParameterBridgeOps).Assembly]);
    }

    [Test]
    public void A_second_write_chains_on_the_basis_the_first_returned(UIApplication ui) {
        using var scoped = new ScopedTestTracker(ui);
        var tracker = scoped.Tracker;
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            tracker.SyncWithUiApplication(ui);
            var info = document.ProjectInformation.Id.Value();
            var detail = _ops["revit.detail.parameter-values"];
            var apply = _ops["revit.apply.parameter-values"];
            using var queue = new InlineRevitTaskQueue(ui);
            var serializer = JsonSerializer.Create(RevitDataJson.Wire);

            (ParameterTarget? Current, DocumentBasisRef? After) Run(
                Op op, DocumentBasisRef reviewed, ParameterValueApplyRequest request, string? expectedRefusalCode = null) {
                var metadataJson = new JsonObject {
                    ["via"] = "test-reviewed-chain",
                    ["key"] = reviewed.Key,
                    ["changeRevision"] = reviewed.Revision,
                    ["source"] = reviewed.Source
                }.ToJsonString();
                var tracked = tracker.TryGet(document);
                var expectedFence = tracked?.Fence;
                var context = new PeBasicOperationContext(
                    Guid.NewGuid().ToString("D"),
                    op.Key,
                    JsonConvert.SerializeObject(request, RevitDataJson.Wire),
                    expectedFence,
                    CancellationToken.None,
                    metadataJson);
                var reply = ProductOpDispatcher.ExecuteSdkAsync(op, context, queue, tracker);
                Assert.That(reply.IsCompleted, Is.True);
                var outcome = reply.GetAwaiter().GetResult();
                var diagnostic = $"{op.Key} returned verdict={outcome.Verdict}, code={outcome.Error?.Code}, message={outcome.Error?.Message}";
                if (outcome.Verdict != OpVerdict.Committed) TestContext.WriteLine(diagnostic);
                var expectedVerdict = expectedRefusalCode is null ? OpVerdict.Committed : OpVerdict.Rejected;
                Assert.That((outcome.Verdict, outcome.Error?.Code), Is.EqualTo((expectedVerdict, expectedRefusalCode)), diagnostic);
                if (expectedRefusalCode is not null) return default;

                var data = JsonConvert.DeserializeObject<ParameterValueApplyData>(outcome.ResultJson!, RevitDataJson.Wire)!;
                var edit = data.Results.Single();
                Assert.That(edit.Ok, Is.True, $"{op.Key} edit failed ({edit.Code}): {edit.Error}");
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
