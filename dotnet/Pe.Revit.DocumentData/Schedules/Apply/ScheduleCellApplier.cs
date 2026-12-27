using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.DocumentData.Schedules.Collect;
using Pe.Revit.Tasks;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;

namespace Pe.Revit.DocumentData.Schedules.Apply;

public static class ScheduleCellApplier {
    public static ScheduleCellApplyData ApplyReviewedScheduleCells(
        this Document document,
        ScheduleCellApplyRequest request,
        CancellationToken cancellationToken = default
    ) {
        cancellationToken.ThrowIfCancellationRequested();
        var edits = request.Edits ?? [];
        if (edits.Count > ParameterValueApplyBounds.MaxEditsPerCall)
            throw new ArgumentException($"Edit count {edits.Count} exceeds the {ParameterValueApplyBounds.MaxEditsPerCall}-cell cap.", nameof(request));
        if (edits.Count == 0)
            return new ScheduleCellApplyData(0, 0, request.DryRun, [], []);

        if (!document.TryGetUserSchedule(request.ScheduleId.ToElementId(), out var schedule) || !string.Equals(schedule.UniqueId, request.ScheduleUniqueId, StringComparison.Ordinal))
            throw new ArgumentException("Schedule id and uniqueId must resolve to the same schedule.", nameof(request));

        if (request.DryRun)
            return ApplyCore(document, schedule, request, cancellationToken);

        using var transaction = DocumentSandbox.BeginCommit(document,
            string.IsNullOrWhiteSpace(request.TransactionName) ? "Pe Apply Reviewed Schedule Cells" : request.TransactionName!,
            DocumentTx.RejectErrors,
            edits.SelectMany(edit => edit.ExpectedBinding.Targets ?? []).Select(target => target.ElementId.ToElementId()));

        var result = ApplyCore(document, schedule, request, cancellationToken);
        if (result.AppliedParameterWrites == 0) return result;
        var commitFailures = new List<(bool IsError, string Message)>();
        result = ParameterValueApplier.Commit(transaction, commitFailures) is { } reason
            ? result with {
                AppliedCells = 0, AppliedParameterWrites = 0,
                Results = result.Results.Select(cell => cell.Ok ? cell with {
                    Ok = false, Error = reason, ParameterResults = ParameterValueApplier.NotKept([cell.ParameterResults], reason)[0]
                } : cell).ToList()
            }
            : result with { Results = result.Results.Select(cell => cell with {
                ParameterResults = ParameterValueApplier.WithKept(document, cell.ParameterResults) }).ToList() };
        return result with { Diagnostics = result.Diagnostics.Concat(commitFailures.Select(failure =>
            new RevitDataIssue("ScheduleCellApplyCommitFailure", failure.IsError ? RevitDataIssueSeverity.Error : RevitDataIssueSeverity.Warning,
                failure.Message))).ToList() };
    }

    private static ScheduleCellApplyData ApplyCore(
        Document document,
        ViewSchedule schedule,
        ScheduleCellApplyRequest request,
        CancellationToken cancellationToken
    ) {
        var issues = new List<RevitDataIssue>();
        var projection = ScheduleQueryCollector.CollectRequestedCells(document, schedule,
            request.Edits.Select(edit => (edit.RowNumber, edit.ColumnNumber)).ToList(), issues);
        var itemized = schedule.Definition.IsItemized;
        var identicalRows = (projection?.Rows ?? []).ToDictionary(row => row.RowNumber, row => itemized ? row.SubjectIds.Count : 1);
        var current = (projection?.Rows ?? [])
            .SelectMany(row => (row.Bindings ?? []).Select(binding => (row.RowNumber, binding.ColumnNumber, Binding: binding)))
            .ToDictionary(item => (item.RowNumber, item.ColumnNumber), item => item.Binding);

        var cells = request.Edits.Select((edit, index) => {
            var binding = current.GetValueOrDefault((edit.RowNumber, edit.ColumnNumber));
            return (Index: index, Edit: edit, Current: binding, Error: ValidateCell(edit.ExpectedBinding, binding, identicalRows.GetValueOrDefault(edit.RowNumber)));
        }).ToList();
        var admitted = cells.Where(cell => cell.Error == null).ToList();
        var groups = admitted.Select(cell => (IReadOnlyList<ParameterValueEdit>)cell.Edit.ExpectedBinding.Targets
            .Select(target => new ParameterValueEdit(target.ElementId, target.ParameterId, null,
                cell.Edit.Value, cell.Edit.Unit, cell.Edit.RawInternal, target))
            .ToList()).ToList();

        if (!request.DryRun && groups.Count != 0)
            cancellationToken.ThrowIfCancellationRequested();
        var answers = ParameterValueApplier.ApplyGroups(document, groups, request.DryRun,
            request.DryRun ? ParameterEditPlan.Evidence.IfGiven : ParameterEditPlan.Evidence.Required);
        var leavesOf = new IReadOnlyList<ParameterValueEditResult>[cells.Count];
        for (var i = 0; i < admitted.Count; i++)
            leavesOf[admitted[i].Index] = answers[i];

        var results = cells.Select(cell => {
            var leaves = leavesOf[cell.Index] ?? [];
            var refused = cell.Error == null ? leaves.FirstOrDefault(leaf => !leaf.Ok) : null;
            return new ScheduleCellEditResult(cell.Index, cell.Edit.RowNumber, cell.Edit.ColumnNumber,
                cell.Error == null && leaves.Count != 0 && leaves.All(leaf => leaf.Ok),
                cell.Error ?? refused?.Error,
                cell.Current, leaves, cell.Error == StaleCell ? EditRefusalCode.TargetEvidenceStale : refused?.Code, refused?.CauseCode);
        }).ToList();
        var appliedWrites = request.DryRun ? 0 : groups.Zip(answers, (edits, leaves) => edits.Zip(leaves, (edit, leaf) => (edit, leaf)))
            .SelectMany(pairs => pairs).Where(pair => pair.leaf.Ok)
            .Select(pair => (pair.edit.ElementId, pair.edit.ParameterId)).Distinct().Count();
        var appliedCells = request.DryRun ? 0 : results.Count(result => result.Ok);
        return new ScheduleCellApplyData(appliedCells, appliedWrites, request.DryRun, results, issues);
    }

    private const string StaleCell = "Reviewed schedule cell evidence is stale.";

    private static string? ValidateCell(ScheduleCellBinding expected, ScheduleCellBinding? current, int identicalRows) {
        if (current == null)
            return "Requested schedule cell is unavailable.";
        if (expected.Blocker != ScheduleCellBindingBlocker.None)
            return SameCell(expected, current)
                ? $"Schedule cell is unavailable for mutation ({current.Blocker})."
                : StaleCell;
        if (expected.Targets == null || expected.Targets.Count == 0)
            return "Reviewed binding is missing canonical target evidence.";
        if (!SameCell(expected, current))
            return StaleCell;
        if (current.Blocker != ScheduleCellBindingBlocker.None || current.Targets.Count == 0)
            return $"Schedule cell is unavailable for mutation ({current.Blocker}).";
        if (identicalRows > 1 && (current.Targets.Count > 1 || !current.IsTypeParameter))
            return $"This row reads the same as {identicalRows - 1} other element(s) in an itemized schedule, so it does not say which one it shows. Nothing was written. Add a column that tells them apart, or edit the element itself.";
        return null;
    }

    private static bool SameCell(ScheduleCellBinding left, ScheduleCellBinding right) =>
        left.ColumnNumber == right.ColumnNumber && left.ParameterId == right.ParameterId &&
        string.Equals(left.ParameterName, right.ParameterName, StringComparison.Ordinal) &&
        left.StorageType == right.StorageType && left.IsTypeParameter == right.IsTypeParameter &&
        left.IsEditable == right.IsEditable && left.Blocker == right.Blocker &&
        left.HasMixedValues == right.HasMixedValues &&
        left.TargetElementIds.SequenceEqual(right.TargetElementIds) &&
        (left.Targets ?? []).Select(Key).SequenceEqual(right.Targets.Select(Key));

    private static (long, long) Key(ParameterTarget target) => (target.ElementId, target.ParameterId);
}
