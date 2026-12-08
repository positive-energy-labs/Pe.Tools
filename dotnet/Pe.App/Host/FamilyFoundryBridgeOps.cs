using Pe.Shared.Product;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Failures;
using Autodesk.Revit.DB;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Pods;
using Pe.Revit;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.FamilyFoundry;
using Pe.Revit.FamilyFoundry.Apply;
using Pe.Revit.FamilyFoundry.Capture;
using Pe.Revit.FamilyFoundry.Reconcile;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Pe.Shared.StorageRuntime;
using Pe.Shared.StorageRuntime.Modules;
using FamilyDocument = Pe.Revit.Operations.FamilyDocument;
using System.IO;



namespace Pe.App.Host;

/// <summary>`family.*` acts on the active family document; `families.*` on loaded families in a project.</summary>
internal static class FamilyFoundryBridgeOps {
    [Op("family.capture", OpSubject.FamilyDocument, OpTouches.Geometry, Does = "Capture the active Revit family document as a family.json spec, with per-section coverage and the unmodeled ledger.", Title = "Capture Family", Finds = ["family", "family-json", "capture", "spec", "coverage"], Cost = OpCost.Bounded)]
    private static FamilyCaptureData CaptureFamily(FamilyCaptureRequest _, FamilyDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return CaptureActiveFamily(document.Value);
    }

    [Op("family.plan", OpSubject.FamilyDocument, OpTouches.Geometry, Does = "Diff an inline family spec (`{ select, patch, run }`) against the active family document and return the plan with a deterministic hash.", Title = "Plan Family", Finds = ["family", "spec", "plan", "plan-hash", "reconcile"], Cost = OpCost.Expensive)]
    private static FamilyFoundryPlanData PlanFamily(FamilyPlanRequest request, FamilyDocument document, TransactRead scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return PlanFamilies(request.SpecJson, document.Value, null, request.ExecutionOptions, cancellationToken);
    }

    [Op("family.apply", OpSubject.FamilyDocument, OpTouches.Geometry, Internal = true, Does = "Reconcile the active family document to a saved spec or supplied draft, refusing plan drift, and write the run receipt beside its operation output.", Title = "Apply Family", Finds = ["family", "spec", "apply", "plan-hash", "receipt"], Cost = OpCost.Mutation, Actor = OpActor.Any)]
    private static FamilyFoundryApplyData ApplyFamily(FamilyApplyRequest request, FamilyDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return ApplyWithReceipt("family.apply", request.SpecJson, request.Source,
            request.ExpectedPlanHashes, document.Value, request.ExecutionOptions, plan: request.Plan, cancellationToken: cancellationToken);
    }

    [Op("families.capture", OpSubject.Elements, OpTouches.Geometry, Does = "Open selected loaded families read-only and capture each as a family.json spec with coverage.", Title = "Capture Loaded Families", Finds = ["families", "family-json", "capture", "spec", "coverage"], Cost = OpCost.Expensive, Actor = OpActor.Any)]
    private static FamiliesCaptureData CaptureLoaded(FamiliesCaptureRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return CaptureFamilies(request.FamilyIds, document.Value);
    }

    [Op("families.plan", OpSubject.FamilyDocument, OpTouches.Geometry, Does = "Diff an inline family spec against exactly the passed `familyNames` (exact loaded family names; the spec's `select` only when none are passed) and return the plan per family, each with the id its name resolved to and a deterministic hash. A name that resolves to no single editable family is a refused entry with a null id.", Title = "Plan Loaded Families", Finds = ["families", "spec", "plan", "plan-hash", "reconcile", "bulk"], Cost = OpCost.Expensive, Actor = OpActor.Any)]
    private static FamilyFoundryPlanData PlanLoaded(FamiliesPlanRequest request, ProjectDocument document, TransactRead scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return PlanFamilies(request.SpecJson, document.Value, request.FamilyNames, request.ExecutionOptions, cancellationToken);
    }

    [Op("families.apply", OpSubject.Document, OpTouches.Geometry, Internal = true, Does = "Reconcile explicit loaded families to a saved spec or supplied draft, refusing plan drift per family and any family reloaded since the plan (its name now resolves to another id), and write the run receipt beside its operation output.", Title = "Apply Loaded Families", Finds = ["families", "spec", "apply", "plan-hash", "receipt", "bulk"], Cost = OpCost.Mutation, Actor = OpActor.Any)]
    private static FamilyFoundryApplyData ApplyLoaded(FamiliesApplyRequest request, ProjectDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return ApplyWithReceipt("families.apply", request.SpecJson, request.Source,
            request.ExpectedPlanHashes, document.Value, request.ExecutionOptions, familyNames: request.FamilyNames, plan: request.Plan, cancellationToken: cancellationToken);
    }

    // ADR 0028 keeps raw model-write leaves Internal so a project write passes its command's sealed plan. This one
    // is not Internal: it writes a new .rfa into a fresh run folder and touches no open document (ADR 0038 rule 3:
    // family files carry no guard), and the command that derived it left with the /family route. family.apply and
    // families.apply stay Internal.
    [Op("family.build", OpSubject.FamilyDocument, OpTouches.Geometry, Does = "Build a new Revit family (.rfa) from a family spec JSON file on disk. Nested families resolve beside the spec, or in `modelDirectory`, as a sibling .json spec or .rfa. Touches no open document: the .rfa lands in a fresh run folder beside its receipt and the result names both paths. A build converges or fails; the failure message lists the residue.", Title = "Build Family", Finds = ["family", "family-json", "build", "rfa", "template", "spec", "receipt", "create family"], Cost = OpCost.Mutation, Actor = OpActor.Any,
        Example = "{ \"specPath\": \"C:/Pods/my-pod/settings/family/air-handler.json\" }", Thread = OpThread.Revit)]
    private static FamilyBuildData BuildFamily(FamilyBuildRequest request, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        return BuildFromFile(RevitUiSession.CurrentUIApplication.Application, request);
    }

    /// <summary>The file door: one read of the spec's bytes, composed as a supplied draft, so the run keeps exactly what it built from.</summary>
    internal static FamilyBuildData BuildFromFile(Autodesk.Revit.ApplicationServices.Application application, FamilyBuildRequest request) {
        var specPath = ResolvePath(request.SpecPath, nameof(request.SpecPath));
        if (!File.Exists(specPath)) throw BridgeOperationExceptions.BadRequest($"specPath '{specPath}' does not exist.");
        var composition = new ScriptPodPreparationService().Compose(null, Path.GetFileName(specPath), File.ReadAllText(specPath));
        if (composition.Composed is null)
            throw BridgeOperationExceptions.BadRequest($"'{specPath}' did not compose: {string.Join("; ", composition.Diagnostics.Select(d => d.Message))}");
        return BuildWithReceipt(application, composition.Composed, composition.ToSource(), request.ModelDirectory ?? Path.GetDirectoryName(specPath), specPath);
    }

    /// <summary>A cancelled apply is its own outcome — finished families keep their receipts.</summary>
    private const string CancelledCode = "Cancelled";

    /// <summary>
    ///     The one build edge: bridge op and palette both land here, and both leave a run in machine state,
    ///     keyed on the source pod's id (ADR 0037 rule 6: a pod may be shared, so a run writes nothing into it).
    ///     The run folder is the output folder — a build never writes outside its own fresh run, so there
    ///     is nothing to overwrite and no path to validate.
    /// </summary>
    internal static FamilyBuildData BuildWithReceipt(Autodesk.Revit.ApplicationServices.Application application, string specJson, PodComposedSource composed,
        string? modelDirectory, string? specPath = null, ScriptPodPreparationService? pods = null) {
        var parsed = FamilyModelJson.Parse(specJson);
        if (parsed.Value == null || parsed.Diagnostics.Count != 0)
            throw BridgeOperationExceptions.BadRequest(string.Join(Environment.NewLine, parsed.Diagnostics.Select(item => $"{item.Path}: {item.Message}")));
        var (run, inputOutputs) = EngineEdge.StartRun(composed, new {
            operation = "family.build",
            target = new { kind = "new-family-document", process = EngineEdge.ProcessEvidence(), revitVersion = application.VersionNumber },
            options = new { specPath, modelDirectory }
        }, specJson, pods: pods);
        var outputPath = Path.Combine(run, $"{FileName(parsed.Value.Family.Name)}.rfa");
        var source = composed.Root;
        var handled = new List<(bool IsError, string Message)>();
        try {
            var (receipt, templatePath, reading) = RevitDialogs.NoModal(handled, () => FamilyModelBuild.BuildAndSave(application, parsed.Value, outputPath, true,
                modelDirectory is null ? null : ResolvePath(modelDirectory, nameof(modelDirectory))));
            var (receiptPath, unsaved) = PodRuns.SettleReceiptIn(run, PodReceipt.ForSource(source, "family.build",
                receipt.PlanHash, receipt.Converged ? PodRunOutcome.Succeeded : PodRunOutcome.Failed, [.. inputOutputs, outputPath], null), EngineEdge.WarningsOutput(handled));
            return new FamilyBuildData(reading, parsed.Value.Family.Name, outputPath, templatePath, receipt.Converged, receipt.Residue.Count, receiptPath, unsaved);
        } catch (Exception exception) when (exception is ArgumentException or InvalidOperationException or FileNotFoundException or DirectoryNotFoundException) {
            _ = PodRuns.SettleReceiptIn(run, PodReceipt.ForSource(source, "family.build", null, PodRunOutcome.Failed, inputOutputs, exception.Message), EngineEdge.WarningsOutput(handled));
            throw BridgeOperationExceptions.BadRequest(exception.Message);
        }
    }

    /// <summary>The family name as a file name; Revit admits characters a path does not.</summary>
    private static string FileName(string familyName) =>
        string.Join("_", familyName.Split(Path.GetInvalidFileNameChars(), StringSplitOptions.RemoveEmptyEntries)) is { Length: > 0 } name
            ? name : "family";

    private static string ResolvePath(string? path, string field) {
        if (string.IsNullOrWhiteSpace(path)) throw BridgeOperationExceptions.BadRequest($"{field} is required.");
        try { return Path.GetFullPath(path); }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException) {
            throw BridgeOperationExceptions.BadRequest($"{field} is invalid: {exception.Message}");
        }
    }

    internal static FamilyCaptureData CaptureActiveFamily(Document document) {
        var model = document.CaptureFamilyModel();
        return new FamilyCaptureData(DateTime.UtcNow.ToString("O"), model.Family.Name, FamilyModelJson.Serialize(model),
            model.Unmodeled.Count, model.Coverage.ToDictionary(p => p.Key, p => p.Value.ToString()), model.CaptureIssues,
            ReadParameterUnits(document));
    }

    /// <summary>
    ///     What each family parameter measures, in the unit THIS document renders it in — an open .rfa
    ///     has its own project units, and a measured cell here shows and stages those. Evidence beside
    ///     the spec; family.json is not touched.
    /// </summary>
    private static Dictionary<string, MeasuredDisplayUnit> ReadParameterUnits(Document document) {
        var units = document.GetUnits();
        var read = new Dictionary<string, MeasuredDisplayUnit>(StringComparer.Ordinal);
        foreach (var parameter in document.FamilyManager.Parameters.Cast<FamilyParameter>()) {
            var name = parameter.Definition?.Name;
            if (string.IsNullOrEmpty(name) || read.ContainsKey(name!))
                continue;
            var displayUnit = MeasuredUnitReader.Read(units, parameter.Definition!.GetDataType());
            if (displayUnit != null)
                read[name!] = displayUnit;
        }
        return read;
    }

    /// <summary>The one apply edge: bridge ops and palettes both land here, and both leave a run in the source pod.</summary>
    internal static FamilyFoundryApplyData ApplyWithReceipt(string operation, string specJson, PodComposedSource composed,
        IReadOnlyDictionary<long, string> expectedPlanHashes, Document document, ExecutionOptions? executionOptions, LoadAndSaveOptions? loadAndSave = null,
        IReadOnlyDictionary<long, string>? familyNames = null, string? plan = null, CancellationToken cancellationToken = default, ScriptPodPreparationService? pods = null) {
        EngineEdge.RequireReachableCentral(document);
        var (run, inputOutputs) = EngineEdge.StartRun(composed, new {
            operation,
            target = EngineEdge.RunTarget(document),
            executionOptions,
            selectedFamilyIds = expectedPlanHashes.Keys.OrderBy(id => id).ToList(),
            expectedPlanHashes,
            familyNames,
            loadAndSave
        }, specJson, plan, pods);
        var source = composed.Root;
        var handled = new List<(bool IsError, string Message)>();
        var artifacts = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, "Pe.Tools", "family-apply", Guid.NewGuid().ToString("N"));
        try {
            var data = RevitDialogs.NoModal(handled, () => ApplyFamilies(specJson, expectedPlanHashes, document, executionOptions, loadAndSave, artifacts, familyNames, cancellationToken));
            var failures = Failures(data);
            var relative = data with {
                Reason = Reason(data, failures),
                Receipts = data.Receipts.Select(r => r with { ArtifactDirectory = r.ArtifactDirectory is { } dir ? RunPath(artifacts, dir) : null }).ToList()
            };
            var outputs = ArtifactFiles(artifacts)
                .Select(file => (name: RunPath(artifacts, file), bytes: File.ReadAllBytes(file)))
                .Append((name: "apply.json", bytes: System.Text.Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(relative, Formatting.Indented))))
                .Concat(failures.Count == 0 ? [] : [(name: "failures.json", bytes: System.Text.Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(failures.Select(f => new { subject = f.Subject, message = f.Message }), Formatting.Indented)))])
                .Concat(EngineEdge.WarningsOutput(handled));
            // Lazy on purpose: the artifact listing and reads run inside SettleReceiptIn, so an output failure after the effect
            // becomes `RunOutputUnsaved` beside the known outcome, never an exception in its place.
            // One family applied is a run that changed Revit, so it succeeded; its failed siblings are on the receipts.
            var (receiptPath, unsaved) = PodRuns.SettleReceiptIn(run, PodReceipt.ForSource(source, operation,
                    data.Receipts.Select(r => r.PlanHash).Where(h => h is not null).Distinct().ToList() is { Count: > 0 } hashes ? string.Join(",", hashes) : null,
                    data.Diagnostics.Any(d => d.Code == CancelledCode) ? PodRunOutcome.Cancelled
                        : data.Receipts.Any(r => r.Success) ? PodRunOutcome.Succeeded : PodRunOutcome.Failed,
                    inputOutputs,
                    relative.Reason),
                outputs);
            return relative with {
                ReceiptPath = receiptPath,
                Diagnostics = unsaved is null ? relative.Diagnostics : [.. relative.Diagnostics, new FamilyFoundryDiagnostic("RunOutputUnsaved", "$", unsaved)],
                Receipts = relative.Receipts.Select(r => r with { ArtifactDirectory = r.ArtifactDirectory is null || receiptPath is null ? null : run }).ToList()
            };
        } finally {
            // Temp cleanup after the effect; a locked file here must not replace the outcome.
            try { if (Directory.Exists(artifacts)) Directory.Delete(artifacts, true); }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { }
        }
    }

    /// <summary>Every failure with its full text: op-level diagnostics first, then each family's own. The run keeps it as `failures.json`.</summary>
    private static List<(string Subject, string Message)> Failures(FamilyFoundryApplyData data) =>
        data.Diagnostics.Select(d => (Subject: d.Code, Message: d.Message))
            .Concat(data.Receipts.Where(r => !r.Success).Select(r => (
                Subject: r.FamilyName,
                Message: string.Join(Environment.NewLine, new[] { r.Error }.Concat(r.Errors).OfType<string>().Where(m => m.Length > 0).DefaultIfEmpty("failed with no message")))))
            .ToList();

    /// <summary>
    ///     One sentence naming the first failure (w8-revit trip 7: `reason` was kilobytes of stack trace). The innermost
    ///     exception message on its first line is the cause; the trace stays in `failures.json`.
    /// </summary>
    private static string? Reason(FamilyFoundryApplyData data, List<(string Subject, string Message)> failures) {
        if (failures.Count == 0) return null;
        var (subject, message) = failures[0];
        var line = message.Split('\n')[0].Trim();
        var cause = line.LastIndexOf("Exception: ", StringComparison.Ordinal) is var at and >= 0 ? line[(at + "Exception: ".Length)..] : line;
        var failed = data.Receipts.Count(r => !r.Success);
        return failed == 0 ? $"{subject}: {cause}" : $"{failed} of {data.Receipts.Count} families failed; the first, {subject}: {cause}";
    }

    /// <summary>
    ///     An iterator, so the directory is first opened when the outputs are enumerated. `Directory.EnumerateFiles`
    ///     opens it at the call, which would throw after the effect and outside `SettleReceiptIn`.
    /// </summary>
    private static IEnumerable<string> ArtifactFiles(string artifacts) {
        if (!Directory.Exists(artifacts)) yield break;
        foreach (var file in Directory.EnumerateFiles(artifacts, "*", SearchOption.AllDirectories)) yield return file;
    }

    /// <summary>Run outputs are flat file names; an artifact's relative path becomes its `--`-joined name prefix.</summary>
    private static string RunPath(string artifacts, string path) => path[(artifacts.Length + 1)..].Replace(Path.DirectorySeparatorChar.ToString(), "--");

    /// <summary>
    ///     Plans exactly <paramref name="familyNames" /> when passed, each resolved to its one loaded, editable family or refused by
    ///     name; the spec's `select` is the default scope, never a post-filter.
    /// </summary>
    internal static FamilyFoundryPlanData PlanFamilies(string specJson, Document document, IReadOnlyList<string>? familyNames = null, ExecutionOptions? executionOptions = null,
        CancellationToken cancellationToken = default) {
        var (patch, diagnostics) = ParseSpec(specJson);
        if (patch is null) return new FamilyFoundryPlanData([], diagnostics);
        executionOptions ??= new ExecutionOptions();
        if (familyNames is not null && ProjectFamilies.RequestRefusals(familyNames) is { Count: > 0 } refused)
            return new FamilyFoundryPlanData([], refused.Select(r => new FamilyFoundryDiagnostic(r.Code, "$.familyNames", r.Message)).ToList());

        List<(string Name, Family? Family, FamilyFoundryDiagnostic? Refusal)> targets = document.IsFamilyDocument
            ? familyNames is null || familyNames.Contains(document.OwnerFamily.Name, StringComparer.Ordinal)
                ? [(document.OwnerFamily.Name, document.OwnerFamily, null)] : []
            : familyNames is not null
            ? document.ResolveByName(familyNames).Select(r => (r.Name, r.FamilyId is { } id ? (Family?)document.GetElement(id.ToElementId()) : null,
                r.Code is null ? null : new FamilyFoundryDiagnostic(r.Code, "$.familyNames", r.Message!))).ToList()
            : document.FamiliesMatching(patch.Select).Select(f => (f.Name, (Family?)f, (FamilyFoundryDiagnostic?)null)).ToList();
        if (targets.Count == 0)
            return new FamilyFoundryPlanData([], [new FamilyFoundryDiagnostic("FamilyNotFound", "$.familyNames", familyNames is null ? "The spec selects no loaded family." : "The target resolves no loaded family.")]);

        return new FamilyFoundryPlanData(targets.Select(target => {
            var (name, family, refusal) = target;
            if (family is null) return new FamilyFoundryFamilyPlanData(null, name, string.Empty, [], [], [refusal!], []);
            // A cancelled plan returns nothing: the confirmation sheet is only worth reading whole.
            cancellationToken.ThrowIfCancellationRequested();
            try { return WithFamilyDocument(document, family, (famDoc, editDiagnostics) => {
            var preview = famDoc.PreviewFamily(patch, executionOptions);
            var warnings = CaptureIssues(preview.Original, family, editDiagnostics);
            return new FamilyFoundryFamilyPlanData(family.Id.Value(), name, preview.PlanHash,
                preview.Changes.Select(ToChange).ToList(), preview.RunEffects, preview.Diagnostics.Select(ToDiagnostic).ToList(), warnings);
            }); } catch (Exception exception) when (exception is Autodesk.Revit.Exceptions.InvalidOperationException or InvalidOperationException) {
                return new FamilyFoundryFamilyPlanData(family.Id.Value(), name, string.Empty, [], [],
                    [new FamilyFoundryDiagnostic("FamilyEditRefused", "$.familyNames", exception.Message)], []);
            }
        }).ToList(), []);
    }

    /// <summary>
    ///     Run the spec against explicit families, writing engine artifacts under <paramref name="artifactDirectory" />. In a project each
    ///     planned id's name (<paramref name="familyNames" />) is re-resolved first: another id there means a reload since the plan.
    /// </summary>
    internal static FamilyFoundryApplyData ApplyFamilies(string specJson, IReadOnlyDictionary<long, string> expectedPlanHashes, Document document,
        ExecutionOptions? executionOptions, LoadAndSaveOptions? loadAndSave, string artifactDirectory, IReadOnlyDictionary<long, string>? familyNames = null,
        CancellationToken cancellationToken = default) {
        var (patch, diagnostics) = ParseSpec(specJson);
        if (patch is null) return new FamilyFoundryApplyData([], diagnostics);
        executionOptions ??= new ExecutionOptions();
        if (expectedPlanHashes is not { Count: > 0 })
            return new FamilyFoundryApplyData([], [new FamilyFoundryDiagnostic("ExpectedPlanHashesRequired", "$.expectedPlanHashes", "Plan first and pass each family's planHash.")]);
        if (!document.IsFamilyDocument && expectedPlanHashes.Keys.Where(id => familyNames?.ContainsKey(id) != true).ToList() is { Count: > 0 } unnamed)
            return new FamilyFoundryApplyData([], [new FamilyFoundryDiagnostic("FamilyNamesRequired", "$.familyNames",
                $"Pass each planned family's name (the plan's familyName) for id {string.Join(", ", unnamed)}.")]);
        // Re-resolved once, before any family reloads: each name's id at apply against the id its plan sealed.
        var current = document.IsFamilyDocument ? null
            : document.ResolveByName(expectedPlanHashes.Keys.Select(id => familyNames![id]).ToList()).ToDictionary(r => r.Name, StringComparer.Ordinal);

        var runOutput = OutputStorage.ExactDir(artifactDirectory);
        var receipts = new List<FamilyFoundryApplyReceipt>();
        var notStarted = new List<long>();
        foreach (var (familyId, expectedHash) in expectedPlanHashes) {
            // Cancel lands between families and never inside one family's edit: a half-edited
            // family is a worse outcome than a long one.
            if (cancellationToken.IsCancellationRequested) {
                notStarted.Add(familyId);
                continue;
            }

            var resolved = current is null
                ? new FamilyNameResolution(document.OwnerFamily.Name, document.OwnerFamily.Id.Value())
                : current[familyNames![familyId]];
            var familyName = resolved.Name;
            if (resolved.FamilyId != familyId) {
                receipts.Add(Failed(familyId, familyName, resolved.Message ?? (current is null
                    ? $"Element id {familyId} is not this family document's family."
                    : $"'{familyName}' was reloaded since this plan; plan again.")));
                continue;
            }
            var family = current is null ? document.OwnerFamily : (Family)document.GetElement(familyId.ToElementId());
            try {
                var op = new ReconcileFamily(patch, expectedPlanHash: expectedHash, executionOptions: executionOptions);
                var writer = new ProcessingResultBuilder(runOutput).WithProfile(patch, "inline-spec").WithReconcile(op);
                using var processor = new OperationProcessor(document, executionOptions);
                var (contexts, _) = processor.SelectFamilies(() => [family]).WithArtifactWriter(writer)
                    .ProcessQueue(new OperationQueue().Add(op), null, runOutput.DirectoryPath, loadAndSave ?? new LoadAndSaveOptions { OpenOutputFilesOnCommandFinish = false });
                var context = contexts.Single();
                var (logs, error) = context.OperationLogs;
                var receipt = op.LastReceipt;
                var errors = logs?.SelectMany(l => l.Entries).Where(e => e.Status == LogStatus.Error).Select(e => $"{e.Name}: {e.Message}").ToList() ?? [];
                receipts.Add(new FamilyFoundryApplyReceipt(familyId, familyName, error is null && errors.Count == 0 && receipt?.Converged == true, receipt?.Converged ?? false, context.LoadFailureText ?? error?.Message, receipt?.PlanHash,
                    receipt?.Residue.Select(ToChange).ToList() ?? [], errors, context.Artifacts is { } a ? Path.Combine(runOutput.DirectoryPath, a.FamilyDirectory) : null,
                    receipt?.ObservedParametersDigest, context.LoadedFamilyId));
            } catch (Exception exception) {
                receipts.Add(Failed(familyId, familyName, exception.Message));
            }
        }
        return new FamilyFoundryApplyData(receipts, notStarted.Count == 0 ? [] : [
            new FamilyFoundryDiagnostic(CancelledCode, "$.expectedPlanHashes",
                $"Cancelled after {receipts.Count} of {expectedPlanHashes.Count} families. Not started: {string.Join(", ", notStarted)}.")
        ]);
    }

    internal static FamiliesCaptureData CaptureFamilies(IReadOnlyList<long> familyIds, Document document) {
        if (familyIds is not { Count: > 0 })
            return new FamiliesCaptureData([], [new FamilyFoundryDiagnostic("FamilyIdsRequired", "$.familyIds", "At least one explicit family id is required.")]);
        return new FamiliesCaptureData(familyIds.Distinct().Select(familyId => {
            if (document.GetElement(familyId.ToElementId()) is not Family family)
                return new FamilyFoundryFamilyModelData(familyId, null, false, null, new Dictionary<string, string>(), 0, [], $"Element id {familyId} is not a loaded family.");
            try {
                return WithFamilyDocument(document, family, (famDoc, editDiagnostics) => {
                    var model = famDoc.CaptureFamilyModel();
                    var issues = CaptureIssues(model, family, editDiagnostics);
                    return new FamilyFoundryFamilyModelData(familyId, family.Name, true, FamilyModelJson.Serialize(model),
                        model.Coverage.ToDictionary(p => p.Key, p => p.Value.ToString()), model.Unmodeled.Count, issues, null);
                });
            } catch (Exception exception) {
                return new FamilyFoundryFamilyModelData(familyId, family.Name, false, null, new Dictionary<string, string>(), 0, [], exception.Message);
            }
        }).ToList(), []);
    }

    /// <summary>
    ///     Read the explicitly targeted family document, or an independent copy of the exact project-loaded
    ///     family. The engine edge owns the dialog lane here; `ReadFamilyCopy` owns the failures lane.
    /// </summary>
    private static T WithFamilyDocument<T>(Document project, Family family,
        Func<Document, IReadOnlyList<(bool IsError, string Message)>, T> read) {
        EngineEdge.RequireReachableCentral(project);
        var diagnostics = new List<(bool IsError, string Message)>();
        return RevitDialogs.NoModal(diagnostics, () => project.ReadFamilyCopy(family, famDoc => read(famDoc.Document, diagnostics), diagnostics));
    }

    private static IReadOnlyList<RevitDataIssue> CaptureIssues(FamilyModel model, Family family,
        IEnumerable<(bool IsError, string Message)> diagnostics) =>
        diagnostics.Where(diagnostic => !diagnostic.IsError).Select(diagnostic =>
            new RevitDataIssue("FamilyEditWarning", RevitDataIssueSeverity.Warning,
                $"EditFamily for '{family.Name}': {diagnostic.Message}", FamilyName: family.Name))
            .Concat(model.CaptureIssues).ToList();

    /// <summary>
    ///     The spec as authored: a family patch, or a family model member (its `$schema` says which). A model
    ///     applies as a patch with no selector, so the one conversion happens here, never in the engine.
    /// </summary>
    private static (FamilyPatch? Patch, IReadOnlyList<FamilyFoundryDiagnostic> Diagnostics) ParseSpec(string? json) {
        if (string.IsNullOrWhiteSpace(json))
            return (null, [new FamilyFoundryDiagnostic("SpecJsonRequired", "$.specJson", "specJson is required: a family patch or family model member.")]);
        try {
            var spec = JObject.Parse(json!);
            if ((string?)spec["$schema"] is { } schema && schema.EndsWith(SettingsSchemaUrl.Path(FamilyModelSettingsRegistration.Root), StringComparison.OrdinalIgnoreCase)) {
                _ = spec.Remove("$schema");
                return (FamilyPatch.Parse(new JObject { ["patch"] = spec }.ToString()), []);
            }
            return (FamilyPatch.Parse(json!), []);
        }
        catch (JsonException exception) {
            return (null, [new FamilyFoundryDiagnostic("InvalidSpecJson", "$.specJson", exception.Message, "The spec follows the family.json schema; omission = unchanged, null = delete, {} = ensure.")]);
        }
    }

    private static FamilyFoundryChangeData ToChange(FamilyChange c) => new(c.Section, c.Key, c.Kind.ToString(), c.MappedFrom, c.Before, c.After);
    private static FamilyFoundryDiagnostic ToDiagnostic(FamilyModelDiagnostic d) => new(d.Code, d.Path, d.Message);
    private static FamilyFoundryApplyReceipt Failed(long id, string name, string error) => new(id, name, false, false, error, null, [], [error], null, null);
}
