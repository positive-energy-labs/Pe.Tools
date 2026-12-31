using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.RevitData;

namespace Pe.Revit.Operations;

internal static class MemberEffects {
    internal static OperationScope? Create(Type? scope, Document? doc) => scope?.Name switch {
        nameof(TransactRead) => new TransactRead(doc),
        nameof(SessionWrite) => new SessionWrite(doc),
        nameof(ModelWrite) => new ModelWrite(doc),
        nameof(Navigate) => new Navigate(doc),
        nameof(Handoff) => new Handoff(doc),
        _ => null
    };

    internal static Touched Touch(Type? effect, ScopeFacts scope, OperationMonitor.Window? window) {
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
        switch (effect?.Name) {
            case nameof(ModelWrite) when scope.Used || changes.Any(change => change.RolledBack):
                return new Touched.RolledBack();
            case nameof(SessionWrite) when scope.Restores.Count != 0:
                return new Touched.Restored(scope.Restores.Select(View).Distinct().ToList());
            case nameof(Handoff) when scope.Used:
                return new Touched.Unknown(TouchedUnknownReason.PostedCommand);
            case nameof(TransactRead) when scope.Used || changes.Any(change => change.Contained):
                return new Touched.RolledBack();
            default:
                return new Touched.None();
        }
    }

    private static ViewRef View(ScopeRestore restore) => new(restore.DocumentKey, restore.UniqueId, restore.ViewId);
}
