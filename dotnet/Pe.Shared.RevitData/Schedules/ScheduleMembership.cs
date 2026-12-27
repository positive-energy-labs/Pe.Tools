namespace Pe.Shared.RevitData.Schedules;

public static class ScheduleMembership {
    public static Dictionary<int, List<long>> Prove(
        IReadOnlyList<ScheduleRenderedRow> rows, bool itemized, IReadOnlyDictionary<int, long>? identities = null
    ) {
        var shared = new HashSet<long>(rows.SelectMany(row => row.SubjectIds).GroupBy(id => id)
            .Where(group => group.Count() > 1).Select(group => group.Key));
        var proven = new Dictionary<int, List<long>>();
        foreach (var row in rows) {
            var ids = row.SubjectIds;
            if (itemized && identities != null && identities.TryGetValue(row.RowNumber, out var owner)) {
                if (ids.Count == 0 || ids.Contains(owner)) proven[row.RowNumber] = [owner];
            } else if (ids.Count > 0 && (!itemized || ids.Count == 1) && !ids.Any(shared.Contains))
                proven[row.RowNumber] = ids;
        }
        if (itemized && identities != null) {
            foreach (var group in proven.GroupBy(pair => pair.Value.Single()).Where(group => group.Count() > 1))
                foreach (var pair in group) _ = proven.Remove(pair.Key);
        }
        return proven;
    }
}
