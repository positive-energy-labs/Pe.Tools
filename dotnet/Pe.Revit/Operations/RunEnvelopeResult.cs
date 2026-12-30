using Pe.Shared.HostContracts.Run;
using Pe.Shared.RevitData;
using PeSdk.Public.Operations;
using PeSdk.Public.Wire;

namespace Pe.Revit.Operations;

public sealed record RunEnvelopeResult<T>(
    T? Value, RunEnvelopeDiagnostics Diagnostics, IReadOnlyList<ObservedChange> Changes,
    IReadOnlyList<(bool IsError, string Message)> Dialogs, Exception? Failure) {
    public bool Succeeded => this.Failure is null && this.ViolationCode is null;
    public string? ViolationCode => this.Diagnostics switch {
        { BlockedIrreversibleEvents.Count: > 0 } => RunEnvelopePolicy.IrreversibleEventBlockedCode,
        { ReadModeMutationBlocked: true } => RunEnvelopePolicy.ReadModeMutationBlockedCode,
        { PostRollbackRestored: false, Mode: RunMode.Preview } => RunEnvelopePolicy.PreviewRollbackUncertainCode,
        { RecoveryUncertain: true } => "ROLLBACK_UNCERTAIN",
        _ => null
    };

    public string? ViolationMessage => this.ViolationCode switch {
        RunEnvelopePolicy.IrreversibleEventBlockedCode => $"Blocked irreversible Revit operation(s) while allowIrreversible is false: {string.Join(", ", this.Diagnostics.BlockedIrreversibleEvents.Select(e => string.IsNullOrWhiteSpace(e.DocumentTitle) ? e.EventName : $"{e.EventName}({e.DocumentTitle})"))}.",
        RunEnvelopePolicy.ReadModeMutationBlockedCode => "Mode 'read' does not permit model mutations. Check rollback diagnostics before retrying.",
        null => null,
        _ => this.Diagnostics.PostRollbackResidue.Count == 0 ? "Run recovery is uncertain. Verify the document before retrying."
            : string.Join(" ", this.Diagnostics.PostRollbackResidue.Select(r => r.Detail))
    };

    internal static RunEnvelopeResult<T> Capture(Func<T> work, Func<(RunEnvelopeDiagnostics Diagnostics, IReadOnlyList<ObservedChange> Changes)> inspect,
        Func<IReadOnlyList<ObservedChange>, PostRollbackEvaluation> evaluateRollback, IReadOnlyList<(bool IsError, string Message)> dialogs,
        bool selfManagedRollback = false) {
        T? value = default;
        Exception? failure = null;
        try { value = work(); }
        catch (Exception ex) { failure = ex; }
        var (diagnostics, changes) = inspect();
        if (diagnostics is { OuterTransactionGroupOpened: true, Assimilated: not true }) {
            PostRollbackEvaluation rollback;
            try { rollback = evaluateRollback(changes); }
            catch (Exception ex) { rollback = new(false, [], [new(0, null, "inspection-failed", $"Rollback verification failed: {ex.Message}")]); }
            diagnostics = diagnostics with {
                PostRollbackRestored = rollback.Restored, PostRollbackChecks = rollback.Checks,
                PostRollbackResidue = rollback.Residue, RecoveryUncertain = diagnostics.RecoveryUncertain || !rollback.Restored
            };
        }
        if (!selfManagedRollback && diagnostics.Mode == RunMode.Read && changes.Any(c => c.Added > 0 || c.Modified > 0 || c.Deleted > 0))
            diagnostics = diagnostics with { ReadModeMutationBlocked = true };
        return new(value, diagnostics, changes, dialogs, failure);
    }
}

internal static class RunFailureEffects {
    public static EffectKnowledge Knowledge(this RunEnvelopeDiagnostics? envelope) => envelope switch {
        { SkipReason: "not-started" } => EffectKnowledge.Unchanged,
        { RolledBack: true, PostRollbackRestored: true, RecoveryUncertain: false } when envelope.BlockedIrreversibleEvents.All(e => e.Cancelled) => EffectKnowledge.Unchanged,
        _ => EffectKnowledge.Unknown
    };
}
