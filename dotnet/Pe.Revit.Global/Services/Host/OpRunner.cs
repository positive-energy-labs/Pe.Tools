using Newtonsoft.Json;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     One finished call. <see cref="Touched" /> is stated whether or not the handler succeeded: a failed or
///     cancelled call may still have written. <see cref="Error" /> records a handler or evidence failure.
/// </summary>
internal sealed record OpRun(object? Response, Touched Touched, string? EvidenceJson, Exception? Error);

/// <summary>
///     The runner (ADR 0042): hands an op the scope its signature names, watches Revit's change events while it
///     runs, and states what it touched. An op cannot state that itself.
/// </summary>
internal static class OpRunner {
    /// <summary>
    ///     Call on the thread the op needs. The scope and the watch open before the handler's first await, and the
    ///     watch closes when the handler's task does, on whatever thread that is. Never throws for a handler failure.
    /// </summary>
    public static Task<OpRun> RunAsync(Op op, string payloadJson, object? document, CancellationToken cancellationToken, string? derivedCommand = null) =>
        RunAsync(op, document, scope => op.ExecuteAsync(payloadJson, document, scope, cancellationToken, derivedCommand));

    internal static async Task<OpRun> RunAsync(Op op, object? document, Func<OperationScope?, Task<object?>> execute) {
        var scope = Scope(op.Definition.Effect, document switch {
            RevitDocument wrapped => wrapped.Value,
            ProjectDocument wrapped => wrapped.Value,
            FamilyDocument wrapped => wrapped.Value,
            _ => null
        });
        // An op off the Revit thread cannot commit; watching it would only mark the calls beside it as overlapped.
        using var window = op.Thread == OpThread.Revit ? OperationMonitor.Watch(scope) : null;
        object? response = null;
        Exception? error = null;
        try {
            response = await execute(scope).ConfigureAwait(false);
        } catch (Exception exception) {
            error = exception;
        }

        if (window?.RecoveryUncertain == true) scope?.MarkRollbackFailed();
        var touched = Touch(op.Definition.Effect, scope?.Facts() ?? ScopeFacts.None, window?.Changes ?? [],
            window?.Overlapped ?? false, window?.Unconfirmed ?? false);
        // Evidence crosses by interface, never by a field name; a response type without it sends none.
        string? evidence = null;
        try {
            if (response is IEvidenced<IObserved> evidenced)
                evidence = JsonConvert.SerializeObject(evidenced.Evidence, SdkOperations.Json);
        } catch (Exception exception) {
            error ??= exception;
        }
        return new OpRun(response, touched, evidence, error);
    }

    private static OperationScope? Scope(OpEffect effect, DbDocument? document) => effect switch {
        OpEffect.TransactRead => new TransactRead(document),
        OpEffect.SessionWrite => new SessionWrite(document),
        OpEffect.ModelWrite => new ModelWrite(document),
        OpEffect.Navigate => new Navigate(document),
        OpEffect.Handoff => new Handoff(document),
        _ => null
    };

    /// <summary>What the scope knows it did, cross-checked against what Revit reported. Pure, so it is tested without Revit.</summary>
    internal static Touched Touch(OpEffect effect, ScopeFacts scope, IReadOnlyList<ObservedChange> changes, bool overlapped, bool unconfirmed = false) {
        var left = scope.Restores.Where(restore => !restore.Held).ToList();
        if (left.Count != 0)
            return new Touched.RestoreFailed(left.Select(restore => new ViewLeft(View(restore),
                restore.What.Codes().Select(code => (ViewLeftover)Enum.Parse(typeof(ViewLeftover), code, true)).ToList())).ToList());

        // A raw group rollback gives us no range. A failed discard, on the other hand,
        // reports the observed commits even if Revit returned RolledBack before verification failed.
        if (unconfirmed && !scope.Undiscarded) return new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect);
        var stray = changes.Where(change => (!change.Contained || scope.Undiscarded)
            && !(change.Transactions.Count != 0 && change.Transactions.All(scope.Own.Contains))).ToList();
        if (stray.Count != 0)
            return overlapped ? new Touched.Unknown(TouchedUnknownReason.Overlapped)
                : new Touched.Wrote(stray.SelectMany(change => change.Transactions).Distinct(StringComparer.Ordinal).ToList(),
                    stray.Sum(change => change.Added), stray.Sum(change => change.Modified), stray.Sum(change => change.Deleted));
        if (scope.Undiscarded) return new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect);
        switch (effect) {
            case OpEffect.ModelWrite when changes.Any(change => change.RolledBack):
                // Nothing stray is left and a group took back what was committed: a preview or explicit rollback.
                return new Touched.RolledBack();
            case OpEffect.SessionWrite when scope.Restores.Count != 0:
                return new Touched.Restored(scope.Restores.Select(View).Distinct().ToList());
            case OpEffect.Handoff when scope.Used:
                return new Touched.Unknown(TouchedUnknownReason.PostedCommand);
            case OpEffect.TransactRead when scope.Used || changes.Any(change => change.Contained):
                return new Touched.RolledBack();
            default:
                return new Touched.None();
        }
    }

    private static ViewRef View(ScopeRestore restore) => new(restore.DocumentKey, restore.UniqueId, restore.ViewId);
}
