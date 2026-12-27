using Pe.Revit.Public.Db;
using Pe.Shared.RevitData.Families;
using Serilog;

namespace Pe.Revit.Failures;

public static class PeToolsFailureHandling {
    private static readonly FailureResolutionType[] NonModalResolutionPreference = [
        FailureResolutionType.UnlockConstraints,
        FailureResolutionType.DetachElements,
        FailureResolutionType.FixElements,
        FailureResolutionType.DeleteElements,
        FailureResolutionType.SkipElements
    ];

    public static FailureProcessingResult RejectErrors(FailuresAccessor accessor,
        ICollection<(bool IsError, string Message)> diagnostics, bool suppressWarnings = true) {
        var error = false;
        foreach (var failure in accessor.GetFailureMessages()) {
            var isError = failure.GetSeverity() != FailureSeverity.Warning;
            error |= isError;
            var action = isError ? "Rejected error" : suppressWarnings ? "Acknowledged warning" : "Observed warning";
            diagnostics.Add((isError, $"{action}: {DescribeFailure(failure)}"));
            if (!isError && suppressWarnings) accessor.DeleteWarning(failure);
        }
        return error ? FailureProcessingResult.ProceedWithRollBack : FailureProcessingResult.Continue;
    }

    public static FailureProcessingResult RejectUnsafeFamilyCopyFailures(FailuresAccessor accessor,
        ICollection<(bool IsError, string Message)> diagnostics) {
        var reject = false;
        foreach (var failure in accessor.GetFailureMessages()) {
            var acknowledged = failure.GetSeverity() == FailureSeverity.Warning &&
                               failure.GetFailureDefinitionId() == BuiltInFailures.DimensionFailures.UnstableConstraintInFamily;
            reject |= !acknowledged;
            diagnostics.Add((!acknowledged,
                $"{(acknowledged ? "Acknowledged warning" : failure.GetSeverity() == FailureSeverity.Warning ? "Rejected warning" : "Rejected error")}: {DescribeFailure(failure)}"));
            if (acknowledged) accessor.DeleteWarning(failure);
        }
        return reject ? FailureProcessingResult.ProceedWithRollBack : FailureProcessingResult.Continue;
    }

    internal static string DescribeFailure(FailureMessageAccessor failureMessage) {
        var description = failureMessage.GetDescriptionText();
        var failureGuid = failureMessage.GetFailureDefinitionId().Guid;
        string elements;
        try {
            elements = string.Join(", ", failureMessage.GetFailingElementIds()
                .Select(id => id.ToString()).OrderBy(id => id, StringComparer.Ordinal));
        } catch {
            elements = string.Empty;
        }
        var identity = elements.Length == 0 ? failureGuid.ToString() : $"{failureGuid}; elements: {elements}";
        return string.IsNullOrWhiteSpace(description)
            ? identity
            : $"{description} [{identity}]";
    }

    internal static string DescribeFailure(RevitFailureRecord failure) {
        var ids = failure.FailingElementIds ?? [];
        var uids = failure.FailingElementUniqueIds ?? [];
        var parts = new List<string>(ids.Count);
        for (var i = 0; i < ids.Count; i++) {
            var uid = i < uids.Count ? uids[i] : null;
            parts.Add(!string.IsNullOrEmpty(uid) ? $"{uid} (id {ids[i]})" : $"id {ids[i]}");
        }
        var elements = string.Join(", ", parts);
        var def = failure.FailureDefinitionId?.ToString() ?? string.Empty;
        var identity = elements.Length == 0 ? def : $"{def}; elements: {elements}";
        return string.IsNullOrWhiteSpace(failure.Description) ? identity : $"{failure.Description} [{identity}]";
    }

    public static IEnumerable<(bool IsError, string Message)> Diagnostics(this DocumentTxResult result) =>
        result.Failures.Select(failure => (failure.ResolutionFate is FailureResolutionFate.Rejected or FailureResolutionFate.RolledBack, failure.ResolutionFate switch {
            FailureResolutionFate.Rejected or FailureResolutionFate.RolledBack => $"Rejected {(string.Equals(failure.Severity, "Warning", StringComparison.OrdinalIgnoreCase) ? "warning" : "error")}: {DescribeFailure(failure)}",
            FailureResolutionFate.Resolved => $"Resolved failure: {DescribeFailure(failure)}",
            _ => $"Acknowledged warning: {DescribeFailure(failure)}"
        }));

    public static IReadOnlyList<string> Warnings(this DocumentTxResult result) => result.Failures
        .Where(failure => failure.ResolutionFate is not (FailureResolutionFate.Rejected or FailureResolutionFate.RolledBack))
        .Select(failure => (failure.ResolutionFate == FailureResolutionFate.Resolved ? "Revit fixed this itself: " : "") + failure.Description
            + (failure.FailingElementIds is not { Count: > 0 } eids ? "" : $" (element {string.Join(", ", eids)})"))
        .Distinct().ToList();

    public static string Reason(this DocumentTxNotCommittedException refused) => refused.Result.NewlyBorrowedElementIds is { Count: > 0 } borrowed
        ? $"{refused.Message} This write borrowed and still holds: {string.Join(", ", borrowed)}."
        : refused.Message;

    public static DocumentTxResult CommitOrThrow(this DocumentTxScope transaction, ICollection<(bool IsError, string Message)>? diagnostics = null) {
        var result = transaction.TryCommit();
        var recorded = Pe.Revit.Operations.OperationMonitor.Raised(result);
        foreach (var diagnostic in result.Diagnostics()) {
            if (diagnostics is not null) diagnostics.Add(diagnostic);
            else if (!recorded) Log.Warning("Revit posted during a write: {Failure}", diagnostic.Message);
        }
        try { return transaction.Commit(); }
        catch (DocumentTxNotCommittedException refused) { throw new InvalidOperationException(refused.Reason(), refused); }
    }

    internal static bool TryChooseResolution(FailuresAccessor accessor, FailureMessageAccessor failure) {
        var type = ResolvePermittedResolutionType(accessor, failure);
        if (type == FailureResolutionType.Invalid) return false;
        failure.SetCurrentResolutionType(type);
        return true;
    }

    private static FailureResolutionType ResolvePermittedResolutionType(
        FailuresAccessor failuresAccessor,
        FailureMessageAccessor failureMessage
    ) {
        FailureResolutionType current;
        try {
            current = failureMessage.GetCurrentResolutionType();
        } catch (Autodesk.Revit.Exceptions.InvalidOperationException) {
            current = FailureResolutionType.Invalid;
        }
        return IsResolutionPermitted(failuresAccessor, failureMessage, current)
            ? current
            : NonModalResolutionPreference.FirstOrDefault(type =>
                IsResolutionPermitted(failuresAccessor, failureMessage, type));
    }

    private static bool IsResolutionPermitted(
        FailuresAccessor failuresAccessor,
        FailureMessageAccessor failureMessage,
        FailureResolutionType resolutionType
    ) =>
        resolutionType != FailureResolutionType.Invalid &&
        failureMessage.HasResolutionOfType(resolutionType) &&
        failuresAccessor.IsFailureResolutionPermitted(failureMessage, resolutionType) &&
        !failuresAccessor.GetAttemptedResolutionTypes(failureMessage).Contains(resolutionType);
}

public sealed class FamilyFailurePolicy {
    public const string ResolvedPrefix = "Resolved ";

    public static readonly IReadOnlyDictionary<string, Guid> KnownFailures = new Dictionary<string, Guid>(StringComparer.Ordinal) {
        ["cantKeepJoined"] = BuiltInFailures.JoinElementsFailures.CannotKeepJoined.Guid,
        ["constraintsNotSatisfied"] = new Guid("74441dd6-e6dd-41ea-a57c-04f4a4957f19"),
        ["sketchConstraintsNotSatisfied"] = new Guid("3012554f-816b-4e6a-9b74-6b3914c87737"),
        ["cantKeepConnectivity"] = new Guid("dd0a16ea-9d2c-467d-b02c-5d86474a5041")
    };

    public static readonly FamilyFailurePolicy Reject = new(null);

    private readonly Dictionary<Guid, (string Name, FailureAction Action)> _actions = new();

    public FamilyFailurePolicy(IReadOnlyDictionary<string, FailureAction>? actions) {
        foreach (var (name, action) in actions ?? new Dictionary<string, FailureAction>()) {
            if (!KnownFailures.TryGetValue(name, out var guid))
                throw new ArgumentException($"run.failures names unknown failure '{name}'. Known: {string.Join(", ", KnownFailures.Keys)}.");
            this._actions[guid] = (name, action);
        }
    }

    public IReadOnlyDictionary<string, FailureAction> Actions => this._actions.Values.ToDictionary(a => a.Name, a => a.Action, StringComparer.Ordinal);

    public static FamilyFailurePolicy Merge(IEnumerable<FamilyFailurePolicy> policies) {
        var merged = new Dictionary<string, FailureAction>(StringComparer.Ordinal);
        foreach (var (name, action) in policies.SelectMany(p => p.Actions)) {
            if (merged.TryGetValue(name, out var existing) && existing != action)
                throw new InvalidOperationException($"run.failures conflict on '{name}': {existing} and {action}.");
            merged[name] = action;
        }
        return merged.Count == 0 ? Reject : new FamilyFailurePolicy(merged);
    }

    public FailureResolutionFate Decide(FailuresAccessor accessor, FailureMessageAccessor failure) {
        var isWarning = failure.GetSeverity() == FailureSeverity.Warning;
        var guid = failure.GetFailureDefinitionId().Guid;
        return this.ActionOn(guid) switch {
            FailureAction.Resolve => PeToolsFailureHandling.TryChooseResolution(accessor, failure) ? FailureResolutionFate.Resolved : FailureResolutionFate.Rejected,
            FailureAction.Delete => isWarning ? FailureResolutionFate.Dismissed : FailureResolutionFate.Rejected,
            _ => isWarning && guid != KnownFailures["cantKeepJoined"] ? FailureResolutionFate.Dismissed : FailureResolutionFate.Rejected
        };
    }

    public IEnumerable<(bool IsError, string Message)> Diagnostics(DocumentTxResult result) =>
        result.Failures.Select(f => this.Describe(f.FailureDefinitionId ?? Guid.Empty, f.ResolutionFate, null, PeToolsFailureHandling.DescribeFailure(f)));

    public FailureProcessingResult Apply(FailuresAccessor accessor, ICollection<(bool IsError, string Message)> diagnostics, bool suppressWarnings = true) {
        var reject = false;
        var resolved = false;
        foreach (var failure in accessor.GetFailureMessages()) {
            var guid = failure.GetFailureDefinitionId().Guid;
            var fate = this.Decide(accessor, failure);
            diagnostics.Add(this.Describe(guid, fate, fate == FailureResolutionFate.Resolved ? failure.GetCurrentResolutionType() : null,
                PeToolsFailureHandling.DescribeFailure(failure)));
            reject |= fate == FailureResolutionFate.Rejected;
            resolved |= fate == FailureResolutionFate.Resolved;
            if (fate == FailureResolutionFate.Resolved) accessor.ResolveFailure(failure);
            else if (fate == FailureResolutionFate.Dismissed && (suppressWarnings || this.ActionOn(guid) == FailureAction.Delete)) accessor.DeleteWarning(failure);
        }
        return reject ? FailureProcessingResult.ProceedWithRollBack
            : resolved ? FailureProcessingResult.ProceedWithCommit
            : FailureProcessingResult.Continue;
    }

    private FailureAction ActionOn(Guid failure) => this._actions.TryGetValue(failure, out var named) ? named.Action : FailureAction.Reject;

    private (bool IsError, string Message) Describe(Guid failure, FailureResolutionFate fate, FailureResolutionType? resolution, string text) =>
        (fate is FailureResolutionFate.Rejected or FailureResolutionFate.RolledBack, (this.ActionOn(failure), fate) switch {
            (FailureAction.Resolve, FailureResolutionFate.Resolved) => resolution.HasValue
                ? $"{ResolvedPrefix}{this._actions[failure].Name} with {resolution}: {text}"
                : $"{ResolvedPrefix}{this._actions[failure].Name}: {text}",
            (FailureAction.Resolve, _) => $"{this._actions[failure].Name} offers no permitted resolution: {text}",
            (FailureAction.Delete, FailureResolutionFate.Dismissed) => $"Deleted {this._actions[failure].Name}: {text}",
            (FailureAction.Delete, _) => $"{this._actions[failure].Name} is an error and cannot be deleted: {text}",
            _ => text
        });
}
