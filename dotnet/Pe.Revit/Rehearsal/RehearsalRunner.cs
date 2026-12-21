using System.Runtime.ExceptionServices;
using Autodesk.Revit.DB;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Failures;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Rehearsal;

internal sealed record RehearsalRunSpec(
    string Name, string RecipeSha256, string? RunId = null, RehearsalAlternativeRef? Alternative = null,
    int OptionCount = 1, TransactRead? Scope = null, CancellationToken CancellationToken = default,
    IReadOnlyList<long>? SystemIds = null, Func<RehearsalStepContext, SpaceStagingReceipt?>? Capture = null);

internal sealed record RehearsalExecution<T>(RehearsalOutcome Outcome, T? Value);

internal sealed class RehearsalStepContext(Document document, RehearsalRunSpec spec, OperationMonitor.Window window) {
    public Document Document => document;
    public CancellationToken CancellationToken => spec.CancellationToken;
    public IReadOnlyList<long> SystemIds => spec.SystemIds ?? [];
    public void ThrowIfCancellationRequested() => this.CancellationToken.ThrowIfCancellationRequested();

    public T CommitStep<T>(string name, Func<T> work) {
        this.CancellationToken.ThrowIfCancellationRequested();
        var diagnostics = new List<(bool IsError, string Message)>();
        using var sandbox = DocumentSandbox.BeginCommit(document, DocumentSandbox.TransactionNamePrefix + name);
        var options = sandbox.Transaction.GetFailureHandlingOptions();
        _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(a => PeToolsFailureHandling.RejectErrors(a, diagnostics)));
        _ = options.SetClearAfterRollback(true);
        _ = options.SetForcedModalHandling(false);
        sandbox.Transaction.SetFailureHandlingOptions(options);
        var result = work();
        sandbox.Complete();
        this.CancellationToken.ThrowIfCancellationRequested();
        return result;
    }

    private IEnumerable<ObservedIds> Changes => window.Changes.Select(c => c.Ids).OfType<ObservedIds>();
    public IEnumerable<long> CollectTouchedElementIds() => this.Changes.SelectMany(c => c.Added.Concat(c.Modified)).Distinct();
    public IEnumerable<long> Added => this.Changes.SelectMany(c => c.Added).Distinct();
    public IEnumerable<long> Deleted => this.Changes.SelectMany(c => c.Deleted).Except(this.Added);
    public IReadOnlyList<Element> Created() => this.Added.Select(id => document.GetElement(id.ToElementId())).OfType<Element>().ToArray();
    public IReadOnlyList<string> CollectCreatedUniqueIds() => this.Created().Select(e => e.UniqueId).ToArray();
}

internal static class RehearsalRunner {
    public static RehearsalExecution<T> RunInPlace<T>(
        Document document, RehearsalRunSpec spec, Func<RehearsalStepContext, T> executeSteps,
        Func<RehearsalStepContext, T, IReadOnlyList<DuctSystem>>? readSystems = null
    ) {
        var before = PeDocumentIdentity.Observe(document);
        var run = spec.RunId ?? Guid.NewGuid().ToString("D");
        var key = PeDocumentIdentity.KeyOf(document).Value;
        var fence = before.ToWire().Fence;
        var refusal = RehearsalPolicy.Refusal(document.IsWorkshared, document.IsReadOnly, document.IsModifiable, spec.OptionCount);
        if (refusal != null || spec.CancellationToken.IsCancellationRequested)
            return new(new(run, spec.RecipeSha256, spec.Alternative, key, fence,
                refusal != null ? RehearsalState.Refused : RehearsalState.Cancelled,
                new(false, before.Revision, before.Revision, false, null, false, [], []),
                [], null, [], [], refusal ?? "Cancelled before rehearsal."), default);

        var scope = spec.Scope ?? new TransactRead(document);
        if (!scope.IsFor(document)) throw new ArgumentException("Rehearsal scope belongs to another document.");
        var dirty = document.IsModified;
        OperationMonitor.Attach(document.Application);
        using var watch = OperationMonitor.Watch(scope, document, scope);
        var ctx = new RehearsalStepContext(document, spec, watch);
        var opened = false;
        var rolledBack = false;
        var revision = before.Revision;
        var opaque = true;
        var residue = new List<RehearsalResidue>();
        var checks = new List<string>();
        var created = new Dictionary<long, string>();
        T? result = default;
        IReadOnlyList<DuctSystem> systems = [];
        SpaceStagingReceipt? region = null;
        Exception? failure = null;
        try {
            // Catch recipe failures inside Run. A throw escaping Run itself means uncertain
            // group start, rollback or disposal, even if the scope has no failure flag.
            _ = scope.Run(spec.Name, () => {
                opened = true;
                try {
                    ctx.ThrowIfCancellationRequested();
                    result = executeSteps(ctx);
                    ctx.ThrowIfCancellationRequested();
                    systems = readSystems?.Invoke(ctx, result) ?? [];
                    ctx.ThrowIfCancellationRequested();
                    region = spec.Capture?.Invoke(ctx);
                } catch (Exception ex) { failure = ex; }
                // A step can throw after committing. Keep its IDs before rollback without replacing its error.
                try {
                    foreach (var e in ctx.Created()) created.Add(e.Id.Value(), e.UniqueId);
                    ctx.ThrowIfCancellationRequested();
                } catch (Exception ex) { failure ??= ex; }
                return true;
            });
            rolledBack = !scope.Facts().Undiscarded;
            checks.Add("rollback-status");
            if (!rolledBack) residue.Add(new(0, null, "rollback-failed", "The rollback group did not close cleanly."));
            if (document.IsModifiable) residue.Add(new(0, null, "modifiable", "A transaction remained open."));
            checks.Add("document-not-modifiable");
            if (dirty != document.IsModified) residue.Add(new(0, null, "document-dirty-after-rollback", "The document dirty state changed."));
            checks.Add("document-dirty-state");
            foreach (var id in ctx.Added) {
                if (document.GetElement(id.ToElementId()) is not { } e) continue;
                created[id] = e.UniqueId;
                residue.Add(new(id, created[id], "still-present", "A created element survived rollback."));
            }
            checks.Add("added-absent");
            foreach (var id in ctx.Deleted)
                if (document.GetElement(id.ToElementId()) is null)
                    residue.Add(new(id, null, "still-missing", "A deleted element was not restored."));
            checks.Add("deleted-present");
            var after = PeDocumentIdentity.Observe(document);
            revision = after.Revision;
            opaque = DocumentIntervalPolicy.CheckInterval(PeDocumentIdentity.ChangesSince(document, before), before, after).IsOpaque;
        } catch (Exception ex) {
            residue.Add(new(0, null, "restoration-uncertain", ex.Message));
        }

        var restored = rolledBack && residue.Count == 0;
        if (!restored) scope.MarkRollbackFailed();
        var cancelled = failure is OperationCanceledException && spec.CancellationToken.IsCancellationRequested;
        if (restored && !cancelled && failure != null) ExceptionDispatchInfo.Capture(failure).Throw();
        var state = !restored ? RehearsalState.Incident : cancelled ? RehearsalState.Cancelled : RehearsalState.Confirmed;
        var reason = restored ? failure?.Message : string.Join(" ", residue.Select(r => r.Detail).Append(failure?.Message).Where(message => !string.IsNullOrEmpty(message)));
        var restoration = new RehearsalRestoration(opened, before.Revision, revision, opaque,
            opened ? rolledBack : null, restored, residue, checks);
        var confirmed = state == RehearsalState.Confirmed;
        return new(new(run, spec.RecipeSha256, spec.Alternative, key, fence, state, restoration,
            confirmed ? systems : [], region, created.Values.ToArray(), created.Keys.ToArray(), reason), confirmed ? result : default);
    }
}
