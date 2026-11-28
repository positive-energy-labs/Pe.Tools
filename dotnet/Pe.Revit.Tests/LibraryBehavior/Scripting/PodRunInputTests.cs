using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;
using System.Text;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class PodRunInputTests {
    private string _home = null!;
    private ScriptPodPreparationService _pods = null!;
    private readonly List<string> _podIds = [];

    [SetUp]
    public void SetUp() {
        this._podIds.Clear();
        this._home = Path.Combine(Path.GetTempPath(), "pe-input-home-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(this._home, "Pods"));
        // Admit only this test's home, never the person's host or its authored Pods.
        this._pods = new ScriptPodPreparationService((key, request) => {
            if (key != "pod.capture") throw new InvalidOperationException($"Unexpected admission: {key}");
            var id = JObject.FromObject(request).Value<string>("pod")!;
            var folder = Path.Combine(this._home, "Pods", id);
            var bundle = new ScriptPodSourceBundle(Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories)
                .Select(path => new ScriptPodSourceFile(Path.GetRelativePath(folder, path).Replace('\\', '/'),
                    Convert.ToBase64String(File.ReadAllBytes(path)))).ToList());
            return JObject.FromObject(new { id, folder = id, directory = folder, contributions = Array.Empty<object>(), memberBundle = bundle, sourceBundle = bundle });
        });
    }

    [TearDown]
    public void TearDown() {
        try {
            foreach (var id in this._podIds) {
                var runs = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, id);
                if (Directory.Exists(runs)) Directory.Delete(runs, true);
                else if (File.Exists(runs)) File.Delete(runs);
            }
        } finally { if (Directory.Exists(this._home)) Directory.Delete(this._home, true); }
    }
    private const string ApplySpec = "{\r\n  \"patch\": { \"parameters\": { \"Proof\": { \"dataType\": \"Text\", \"value\": \"kept\" } } }\r\n}";

    [Test]
    public void Family_apply_success_changes_native_state_and_retains_exact_input(UIApplication ui) {
        var (pod, source, applySpec) = NewPod(ApplySpec);
        Document? document = null;
        try {
            document = NewTwoTypeFamily(ui.Application, "Input apply success");
            var familyId = document.OwnerFamily.Id.Value();
            var plan = FamilyFoundryBridgeOps.PlanFamilies(applySpec, document).Families.Single();
            var result = FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, source,
                new Dictionary<long, string> { [familyId] = plan.PlanHash }, document, null, plan: "plan-action-proof", pods: this._pods);
            var proof = document.FamilyManager.get_Parameter("Proof");
            Assert.Multiple(() => {
                Assert.That(result.Receipts.Single().Success, Is.True);
                Assert.That(proof, Is.Not.Null);
                Assert.That(document.FamilyManager.Types.Size, Is.EqualTo(2));
                Assert.That(document.FamilyManager.Types.Cast<FamilyType>().Select(type => type.AsString(proof)), Is.All.EqualTo("kept"));
            });
            AssertRun(result.ReceiptPath!, "Succeeded", applySpec, "success", "plan-action-proof");
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); DeletePod(pod); }
    }

    [Test]
    public void Family_apply_refusal_cancel_and_input_failure_leave_full_native_state_unchanged(UIApplication ui) {
        var (pod, source, applySpec) = NewPod(ApplySpec);
        var (blockedPod, blockedSource, _) = NewPod(ApplySpec);
        // A file where the pod's run folder would go: the run input cannot be written, so nothing may run.
        var blockedRuns = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, blockedSource.Root.Id!);
        Document? document = null;
        try {
            document = NewTwoTypeFamily(ui.Application, "Input apply refusals");
            var familyId = document.OwnerFamily.Id.Value();
            var baseline = FamilyState(document);
            var failed = FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, source,
                new Dictionary<long, string> { [familyId] = "wrong-plan-hash" }, document, null, pods: this._pods);
            AssertRun(failed.ReceiptPath!, "Failed", applySpec, "failure");
            AssertUnchanged(document, baseline);
            using var cancelled = new CancellationTokenSource();
            cancelled.Cancel();
            var cancelledResult = FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, source,
                new Dictionary<long, string> { [familyId] = "not-read-before-cancellation" }, document, null, cancellationToken: cancelled.Token, pods: this._pods);
            Assert.That(cancelledResult.Receipts, Is.Empty);
            AssertRun(cancelledResult.ReceiptPath!, "Cancelled", applySpec, "cancelled");
            AssertUnchanged(document, baseline);
            var validPlanHash = FamilyFoundryBridgeOps.PlanFamilies(applySpec, document).Families.Single().PlanHash;
            Directory.CreateDirectory(ProductRuntimeLayout.Current.State.RunsPath);
            File.WriteAllText(blockedRuns, "block run directory creation");
            Assert.Throws<IOException>(() => FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, blockedSource,
                new Dictionary<long, string> { [familyId] = validPlanHash }, document, null, pods: this._pods));
            AssertUnchanged(document, baseline);
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); DeletePod(pod); DeletePod(blockedPod); File.Delete(blockedRuns); }
    }

    // ADR 0060: a run input is a stored record, so it names its document by the SDK key and carries the exact open
    // as the full fence beside it. Process evidence stays its own field.
    [Test]
    public void A_native_run_input_names_its_document_by_key_with_the_fence_beside_it(UIApplication ui) {
        var (pod, source, applySpec) = NewPod(ApplySpec);
        var runs = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, source.Root.Id!);
        Document? document = null;
        try {
            document = NewTwoTypeFamily(ui.Application, "Run target proof");
            var plan = FamilyFoundryBridgeOps.PlanFamilies(applySpec, document).Families.Single();
            var result = FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, source,
                new Dictionary<long, string> { [document.OwnerFamily.Id.Value()] = plan.PlanHash }, document, null, pods: this._pods);
            var input = JObject.Parse(File.ReadAllText(Path.Combine(Path.GetDirectoryName(result.ReceiptPath!)!, "input.json")));
            var target = (JObject)input.GetValue("target", StringComparison.OrdinalIgnoreCase)!;
            Assert.That(document.TryGetOpenLifetime(out var key, out var fence), Is.True);
            Assert.Multiple(() => {
                Assert.That(target.GetValue("key", StringComparison.OrdinalIgnoreCase)?.Value<string>(), Is.EqualTo(key.Value));
                Assert.That(target.GetValue("openId", StringComparison.OrdinalIgnoreCase), Is.Null, "an open id is never the document's name");
                var stored = target.GetValue("fence", StringComparison.OrdinalIgnoreCase) as JObject;
                Assert.That((stored?.GetValue("incarnationId", StringComparison.OrdinalIgnoreCase)?.Value<string>(),
                    stored?.GetValue("openId", StringComparison.OrdinalIgnoreCase)?.Value<string>(),
                    stored?.GetValue("keyEpoch", StringComparison.OrdinalIgnoreCase)?.Value<int>()),
                    Is.EqualTo((fence.IncarnationId, fence.OpenId, (int?)fence.KeyEpoch)));
                Assert.That(target.GetValue("process", StringComparison.OrdinalIgnoreCase), Is.Not.Null, "process evidence stays separate");
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            DeletePod(pod);
            if (Directory.Exists(runs)) Directory.Delete(runs, true);
        }
    }

    // ADR 0037 rule 6, on the real run writer: a native apply through the engine edge writes its input, its
    // outputs and its receipt under <state root>\state\Runs\<pod-id>\<run-id>, and no byte into the pod, which
    // may sit in a home other people share. Written by the homes crusade and owed one Revit run.
    // Mutant: put the run back under the pod (`PodRuns.NewRunFolder` to `Path.Combine(<pod folder>, "output", RunId())`)
    // fails the snapshot assert and the state-path assert.
    [Test]
    public void A_native_run_writes_under_machine_state_and_no_byte_into_the_pod(UIApplication ui) {
        var (pod, source, applySpec) = NewPod(ApplySpec);
        Dictionary<string, string> Snapshot() => Directory.EnumerateFileSystemEntries(pod, "*", SearchOption.AllDirectories)
            .ToDictionary(path => Path.GetRelativePath(pod, path), path => File.Exists(path) ? Convert.ToHexString(File.ReadAllBytes(path)) : "<dir>");
        var before = Snapshot();
        var runs = Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, source.Root.Id!);
        Document? document = null;
        try {
            document = NewTwoTypeFamily(ui.Application, "Run writer proof");
            var familyId = document.OwnerFamily.Id.Value();
            var plan = FamilyFoundryBridgeOps.PlanFamilies(applySpec, document).Families.Single();
            var result = FamilyFoundryBridgeOps.ApplyWithReceipt("family.apply", applySpec, source,
                new Dictionary<long, string> { [familyId] = plan.PlanHash }, document, null, pods: this._pods);
            var run = Path.GetDirectoryName(result.ReceiptPath!)!;
            Assert.Multiple(() => {
                Assert.That(result.Receipts.Single().Success, Is.True);
                Assert.That(Snapshot(), Is.EqualTo(before), "the pod is byte-identical after the run");
                Assert.That(Directory.Exists(Path.Combine(pod, "output")), Is.False);
                Assert.That(Path.GetDirectoryName(run), Is.EqualTo(runs));
                Assert.That(runs, Does.Contain(Path.Combine("state", "Runs")));
                Assert.That(runs.StartsWith(ProductPathing.UserRoot(), StringComparison.OrdinalIgnoreCase), Is.False, "run output is outside the user home");
                Assert.That(File.Exists(Path.Combine(run, "input.json")), Is.True);
                Assert.That(Directory.EnumerateFiles(run, "*", SearchOption.AllDirectories).Count(), Is.GreaterThan(3));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
            DeletePod(pod);
            if (Directory.Exists(runs)) Directory.Delete(runs, true);
        }
    }

    [Test]
    public void Family_build_success_retains_exact_input_and_saved_native_value(UIApplication ui) {
        const string spec = "{\r\n  \"family\": { \"name\": \"Input build proof\", \"category\": \"GenericModels\", \"template\": \"Generic Model\", \"placement\": \"OneLevelBased\" },\r\n  \"parameters\": { \"Proof\": { \"dataType\": \"Text\", \"value\": \"built\" } },\r\n  \"types\": { \"A\": {}, \"B\": {} }, \"datums\": { \"Ref. Level\": { \"normal\": \"Z\", \"isLevel\": true } }\r\n}";
        var (pod, source, composed) = NewPod(spec);
        Document? reopened = null;
        try {
            var result = FamilyFoundryBridgeOps.BuildWithReceipt(ui.Application, composed, source, null, pods: this._pods);
            reopened = ui.Application.OpenDocumentFile(result.OutputPath);
            var proof = reopened.FamilyManager.get_Parameter("Proof");
            Assert.Multiple(() => {
                Assert.That(result.Converged, Is.True);
                Assert.That(reopened.FamilyManager.Types.Size, Is.EqualTo(2));
                Assert.That(reopened.FamilyManager.Types.Cast<FamilyType>().Select(type => type.AsString(proof)), Is.All.EqualTo("built"));
            });
            AssertRun(result.ReceiptPath!, "Succeeded", composed, "build-success");
        } finally { RevitFamilyFixtureHarness.CloseDocument(reopened); DeletePod(pod); }
    }

    [Test]
    public void Schedule_apply_success_creates_native_schedule_and_retains_exact_input(UIApplication ui) {
        const string specJson = "{\r\n  \"Name\": \"Input proof schedule\",\r\n  \"CategoryName\": \"Generic Models\",\r\n  \"Fields\": []\r\n}";
        var (pod, source, composed) = NewPod(specJson);
        Document? document = null;
        try {
            document = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
            var applied = ScheduleBridgeOps.ApplySpec(document, composed, source, this._pods);
            var schedule = document.GetElement(new ElementId(applied.Data.ScheduleId)) as ViewSchedule;
            Assert.Multiple(() => {
                Assert.That(schedule, Is.Not.Null);
                Assert.That(schedule!.Name, Is.EqualTo("Input proof schedule"));
                Assert.That(applied.Result.Schedule.Id.Value(), Is.EqualTo(applied.Data.ScheduleId));
            });
            AssertRun(applied.Data.ReceiptPath!, "Succeeded", composed, "schedule-success");
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); DeletePod(pod); }
    }

    private static Document NewTwoTypeFamily(Autodesk.Revit.ApplicationServices.Application application, string name) {
        var document = RevitFamilyFixtureHarness.CreateFamilyDocument(application, BuiltInCategory.OST_GenericModel, name);
        using var transaction = new Transaction(document, "Seed input proof");
        transaction.Start();
        var manager = document.FamilyManager;
        var basis = manager.AddParameter("Basis", GroupTypeId.Geometry, SpecTypeId.Length, false);
        var derived = manager.AddParameter("Derived", GroupTypeId.Geometry, SpecTypeId.Length, false);
        foreach (var (typeName, value) in new[] { ("A", 1d), ("B", 2d) }) {
            manager.CurrentType = manager.NewType(typeName);
            manager.Set(basis, value);
        }
        manager.SetFormula(derived, "Basis * 2");
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return document;
    }

    private static string FamilyState(Document document) {
        var manager = document.FamilyManager;
        var parameters = manager.Parameters.Cast<FamilyParameter>().OrderBy(p => p.Definition.Name, StringComparer.Ordinal).ToList();
        var types = manager.Types.Cast<FamilyType>().OrderBy(t => t.Name, StringComparer.Ordinal).ToList();
        return JsonConvert.SerializeObject(new {
            parameterCount = parameters.Count, typeCount = types.Count,
            parameters = parameters.Select(parameter => new {
                name = parameter.Definition.Name, parameter.IsInstance, parameter.Formula,
                values = types.Select(type => new { type = type.Name, value = Value(type, parameter) }).ToList()
            }).ToList()
        });
    }

    private static object? Value(FamilyType type, FamilyParameter parameter) => parameter.StorageType switch {
        StorageType.Double => type.AsDouble(parameter), StorageType.Integer => type.AsInteger(parameter),
        StorageType.String => type.AsString(parameter), StorageType.ElementId => type.AsElementId(parameter)?.Value(), _ => null
    };

    private static void AssertUnchanged(Document document, string baseline) => Assert.Multiple(() => {
        Assert.That(document.FamilyManager.get_Parameter("Proof"), Is.Null);
        Assert.That(FamilyState(document), Is.EqualTo(baseline));
    });

    /// <summary>
    ///     A pod whose member presets its first section from a dependency, so the run must keep the root and the
    ///     dependency bytes. The composed JSON is the effective input every caller passes.
    /// </summary>
    private (string Folder, PodComposedSource Source, string Composed) NewPod(string spec) {
        var pods = this._pods;
        var id = "input-proof-" + Guid.NewGuid().ToString("N");
        this._podIds.Add(id);
        var folder = Path.Combine(this._home, "Pods", id);
        Directory.CreateDirectory(Path.Combine(folder, "settings"));
        File.WriteAllText(Path.Combine(folder, "pod.json"), $$"""{"schemaVersion":2,"id":"{{id}}","name":"Input proof","version":"1"}""");
        var member = JObject.Parse(spec);
        var first = member.Properties().First();
        first.Remove();
        member.AddFirst(new JProperty("$preset", "@local/base.json"));
        File.WriteAllText(Path.Combine(folder, "settings", "base.json"), new JObject(first) + "  \r\n", new UTF8Encoding(true));
        File.WriteAllText(Path.Combine(folder, "settings", "input.json"), member.ToString(), new UTF8Encoding(false));
        // Setup and composition failures are also covered by the temp-home teardown.
        try {
            var composition = pods.Compose(id, "settings/input.json", null);
            Assert.That(composition.Composed, Is.Not.Null, string.Join("; ", composition.Diagnostics.Select(d => d.Message)));
            return (folder, composition.ToSource(), composition.Composed!);
        } catch {
            DeletePod(folder);
            throw;
        }
    }

    private void AssertRun(string receiptPath, string outcome, string exact, string sample, string? plan = null) {
        var run = Path.GetDirectoryName(receiptPath)!;
        var receipt = JObject.Parse(File.ReadAllText(receiptPath));
        var metadata = JObject.Parse(File.ReadAllText(Path.Combine(run, "input.json")));
        var podId = receipt["podId"]!.Value<string>()!;
        var pod = Path.Combine(this._home, "Pods", podId);
        Assert.Multiple(() => {
            // The run is machine state, keyed on the pod id; the pod itself holds no output.
            Assert.That(Path.GetDirectoryName(run), Is.EqualTo(Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, podId)));
            Assert.That(Directory.Exists(Path.Combine(pod, "output")), Is.False);
            Assert.That(receipt["outcome"]!.Value<string>(), Is.EqualTo(outcome));
            Assert.That(receipt["outputs"]!.Values<string>(), Is.SupersetOf(new[] { "input.json", "effective-input.json", "source/00-input.json", "source/01-base.json" }));
            Assert.That(metadata["operation"]?.Value<string>(), Is.Not.Empty);
            Assert.That(metadata["source"]?["origin"]?.Value<string>(), Is.EqualTo("SavedMember"));
            Assert.That(receipt["origin"]?.Value<string>(), Is.EqualTo("SavedMember"));
            Assert.That(metadata["plan"]?["actionId"]?.Value<string>(), Is.EqualTo(plan));
            Assert.That(metadata["unavailableEvidence"]!.Values<string>(), plan is null ? Is.EqualTo(new[] { "reviewed Work revision" }) : Is.Empty);
            Assert.That(metadata["target"]?["process"]?["processId"]?.Value<int>(), Is.GreaterThan(0));
            Assert.That(File.ReadAllBytes(Path.Combine(run, "effective-input.json")), Is.EqualTo(Encoding.UTF8.GetBytes(exact)));
            Assert.That(File.ReadAllBytes(Path.Combine(run, "source", "00-input.json")), Is.EqualTo(File.ReadAllBytes(Path.Combine(pod, "settings", "input.json"))));
            Assert.That(File.ReadAllBytes(Path.Combine(run, "source", "01-base.json")), Is.EqualTo(File.ReadAllBytes(Path.Combine(pod, "settings", "base.json"))));
        });
        if (Environment.GetEnvironmentVariable("PE_RUN_INPUT_PROOF_ROOT") is { } root) {
            var destination = Path.Combine(root, sample);
            Directory.CreateDirectory(destination);
            foreach (var path in Directory.EnumerateFiles(run, "*", SearchOption.AllDirectories))
                File.Copy(path, Path.Combine(destination, Path.GetRelativePath(run, path).Replace(Path.DirectorySeparatorChar, '_')), true);
        }
    }

    private static void DeletePod(string pod) { if (Directory.Exists(pod)) Directory.Delete(pod, true); }
}
