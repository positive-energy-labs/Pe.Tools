using Pe.Shared.HostContracts.Operations;

namespace Pe.App.Host;

internal static class ScheduleBatchApply {
    private const string Cancelled = "Not run: cancelled before this member";

    internal static IReadOnlyList<ScheduleSpecApplyOutcome> Run(
        IReadOnlyList<ScheduleSpecApplyItem> items,
        Func<ScheduleSpecApplyItem, Action<bool>, ScheduleSpecAppliedData> apply,
        CancellationToken cancellationToken
    ) {
        var outcomes = new List<ScheduleSpecApplyOutcome>(items.Count);
        var hasCommitted = false;
        string? stopReason = null;
        foreach (var item in items) {
            var mayHaveCommitted = false;
            try {
                cancellationToken.ThrowIfCancellationRequested();
                var applied = apply(item, value => mayHaveCommitted = value);
                hasCommitted = true;
                outcomes.Add(new(Applied: applied));
            } catch (Exception exception) when (mayHaveCommitted) {
                outcomes.Add(new(Error: exception.Message, Uncertain: true));
                stopReason = exception is OperationCanceledException
                    ? Cancelled
                    : "Not run: a previous member's commit could not be confirmed";
                break;
            } catch (OperationCanceledException) when (hasCommitted) {
                stopReason = Cancelled;
                break;
            } catch (Exception exception) when (exception is not OperationCanceledException) {
                outcomes.Add(new(Error: exception.Message));
            }
        }
        if (stopReason is not null)
            outcomes.AddRange(Enumerable.Repeat(new ScheduleSpecApplyOutcome(Error: stopReason, NotRun: true),
                items.Count - outcomes.Count));
        return outcomes;
    }
}
