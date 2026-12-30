using Newtonsoft.Json;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

internal sealed record OpRun(object? Response, Touched Touched, string? EvidenceJson, Exception? Error);

internal static class OpRunner {
    public static Task<OpRun> RunAsync(Op op, string payloadJson, object? document, CancellationToken cancellationToken, string? derivedCommand = null) =>
        RunAsync(op, document, scope => op.ExecuteAsync(payloadJson, document, scope, cancellationToken, derivedCommand));

    internal static async Task<OpRun> RunAsync(Op op, object? document, Func<OperationScope?, Task<object?>> execute) {
        var target = document switch {
            RevitDocument wrapped => wrapped.Value,
            ProjectDocument wrapped => wrapped.Value,
            FamilyDocument wrapped => wrapped.Value,
            _ => null
        };
        var scope = Scope(op.Definition.Effect, target);
        using var window = op.Thread == OpThread.Revit ? OperationMonitor.Watch(scope, target) : null;
        object? response = null;
        Exception? error = null;
        try {
            response = await execute(scope).ConfigureAwait(false);
        } catch (Exception exception) {
            error = exception;
        }

        if (window?.RecoveryUncertain == true) scope?.MarkRollbackFailed();
        var touched = Touch(op.Definition.Effect, scope?.Facts() ?? ScopeFacts.None, window);
        string? evidence = null;
        try {
            if (response is IEvidenced<IObserved> evidenced)
                evidence = ProductOpDispatcher.SerializeWire(evidenced.Evidence);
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

    internal static Touched Touch(OpEffect effect, ScopeFacts scope, OperationMonitor.Window? window) {
        var changes = window?.Changes ?? [];
        var left = scope.Restores.Where(restore => !restore.Held).ToList();
        if (left.Count != 0)
            return new Touched.RestoreFailed(left.Select(restore => new ViewLeft(View(restore),
                restore.What.Codes().Select(code => (ViewLeftover)Enum.Parse(typeof(ViewLeftover), code, true)).ToList())).ToList());

        if (window?.Unconfirmed == true && !scope.Undiscarded) return new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect);
        var stray = changes.Where(change => (!change.Contained || scope.Undiscarded)
            && !(change.Transactions.Count != 0 && change.Transactions.All(scope.Own.Contains))).ToList();
        if (stray.Count != 0)
            return window!.Overlapped ? new Touched.Unknown(TouchedUnknownReason.Overlapped)
                : new Touched.Wrote(window.Receipt(stray,
                    stray.Any(change => change.Ids != null) || !changes.Any(change => change.RolledBack), counts => $"Committed: {counts}."));
        if (scope.Undiscarded) return new Touched.Unknown(TouchedUnknownReason.CancelledMidEffect);
        switch (effect) {
            case OpEffect.ModelWrite when changes.Any(change => change.RolledBack):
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
