using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests.Proofs;

/// <summary>
///     A command that writes in several native steps (a batch Families Apply sends one per family) seals one review.
///     Its first write moves the SDK revision, so each later step carries the basis the previous step reported
///     reaching (<see cref="ReviewedStepBasis" />). This drives real model writes through the dispatcher: the chained
///     step runs, the sealed basis is refused once the command has written, and an edit after a step is refused.
/// </summary>
[TestFixture]
public sealed class ReviewedStepChainProofTests {
    [OneTimeSetUp]
    public void RegisterOps() {
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.Bind(new RevitDataRequestService());
    }

    [Test]
    public void A_second_write_chains_on_the_basis_the_first_returned(UIApplication ui) {
        using var tracker = new DocumentTracker(ui);
        var document = ui.Application.NewProjectDocument(UnitSystem.Imperial);
        try {
            var info = document.ProjectInformation.Id.Value();
            var detail = OpRegistry.All.Single(op => op.Key == "revit.detail.parameter-values");
            var apply = OpRegistry.All.Single(op => op.Key == "revit.apply.parameter-values");
            using var queue = new RevitTaskQueue(ui);
            using var scripting = new ScriptingBridgeMessageHandler(() => ui);
            var serializer = JsonSerializer.Create(SdkOperations.Json);

            (ParameterTarget? Current, DocumentBasisRef? After) Run(
                Op op, DocumentBasisRef reviewed, ParameterValueApplyRequest request, string? expectedRefusal = null) {
                var target = new JObject {
                    ["key"] = reviewed.Key,
                    ["fence"] = JObject.FromObject(reviewed.Fence, serializer),
                    ["changeRevision"] = reviewed.Revision,
                    ["source"] = reviewed.Source
                }.ToString(Formatting.None);
                var reply = ProductOpDispatcher.RunSdkAsync(op, ui, Guid.NewGuid().ToString(),
                    JsonConvert.SerializeObject(request, SdkOperations.Json), target, "test-reviewed-chain",
                    (_, _, _, _, _, _) => { }, CancellationToken.None, queue, scripting);
                Assert.That(reply.IsCompleted, Is.True, "The SDK must dispatch inline in this Revit API context.");
                var (verdict, code, message, result, _, evidence) = reply.GetAwaiter().GetResult();
                var diagnostic = $"{op.Key} returned verdict={verdict}, code={code}, message={message}";
                if (verdict != BridgeWire.Verdicts.Ok) TestContext.WriteLine(diagnostic);
                var expectedVerdict = expectedRefusal is null ? BridgeWire.Verdicts.Ok : BridgeWire.Verdicts.Refused;
                Assert.That((verdict, code), Is.EqualTo((expectedVerdict, expectedRefusal)), diagnostic);
                if (expectedRefusal is not null) return default;

                var data = JsonConvert.DeserializeObject<ParameterValueApplyData>(result!, SdkOperations.Json)!;
                var edit = data.Results.Single();
                Assert.That(edit.Ok, Is.True, $"{op.Key} edit failed ({edit.Code}): {edit.Error}");
                var after = evidence is null ? null : JObject.Parse(evidence)["after"]?.ToObject<DocumentBasisRef>(serializer);
                return (edit.Current, after);
            }

            ParameterTarget Review(DocumentBasisRef reviewed, string value) {
                var dry = Run(detail, reviewed, new([new(info, ParameterName: "Client Name", Value: value)]));
                Assert.That(dry.Current, Is.Not.Null, "The detail read must return evidence for the write.");
                return dry.Current!;
            }

            ParameterValueApplyRequest Write(ParameterTarget current, string value) =>
                new([new(info, ParameterId: current.ParameterId, Value: value, Expected: current)]);

            // Step 1 at the sealed review.
            var sealedBasis = PeDocumentIdentity.Observe(document).ToWire();
            var first = Run(apply, sealedBasis, Write(Review(sealedBasis, "First"), "First"));
            var afterFirst = PeDocumentIdentity.Observe(document).ToWire();
            Assert.Multiple(() => {
                Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("First"));
                Assert.That(first.After, Is.EqualTo(afterFirst), "The step reports the basis it left, read in its own API turn.");
                Assert.That(afterFirst.Revision, Is.GreaterThan(sealedBasis.Revision), "A committed write moves the SDK revision.");
            });

            // Step 2 at the sealed review is the regression: the command's own first write reads as a foreign edit.
            var reviewed = Review(first.After!, "Second");
            _ = Run(apply, sealedBasis, Write(reviewed, "Second"), expectedRefusal: "stale-fence");

            // Step 2 chained on step 1's basis runs.
            var second = Run(apply, first.After!, Write(reviewed, "Second"));
            Assert.Multiple(() => {
                Assert.That(second.After, Is.EqualTo(PeDocumentIdentity.Observe(document).ToWire()));
                Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("Second"));
            });

            // A source the document does not descend from is another basis.
            _ = Run(apply, second.After! with { Source = "other-source" }, Write(Review(second.After!, "Third"), "Third"),
                expectedRefusal: "stale-fence");

            // An edit after step 2 is foreign: step 3 chained on step 2's basis is refused and writes nothing.
            var third = Review(second.After!, "Third");
            using (var foreign = new Transaction(document, "foreign edit")) {
                _ = foreign.Start();
                document.ProjectInformation.ClientName = "Foreign";
                _ = foreign.Commit();
            }
            _ = Run(apply, second.After!, Write(third, "Third"), expectedRefusal: "stale-fence");
            Assert.That(document.ProjectInformation.ClientName, Is.EqualTo("Foreign"));
        } finally {
            document.Close(false);
        }
    }
}
