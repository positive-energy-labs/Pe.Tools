using System.ComponentModel;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[Description("One model state. Basis names it within one opening; VersionGuid and SaveNumber name the last saved or synchronized state and survive reopening.")]
public sealed record ModelStateRef(DocumentBasisRef Basis, Guid VersionGuid, int SaveNumber);

[Description("An element by UniqueId. Id is the numeric id, for lookup in this opening only. UniqueId is null when it could not be read: the element is stated as unknown, never dropped.")]
public sealed record WriteElement(long Id, string? UniqueId);

[Description("What became of a failure Revit posted while the transaction committed. Dismissed: a warning, deleted. Resolved: fixed with the failure's Resolution. Rejected: the transaction rolled back.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum WriteFailureFate {
    Dismissed,
    Resolved,
    Rejected
}

[Description("One failure in Revit's words. Definition is the Revit failure definition GUID. Severity is Revit's FailureSeverity: Warning, Error or DocumentCorruption. Resolution is Revit's FailureResolutionType, the fix that was applied, and is null unless Fate is Resolved.")]
public sealed record WriteFailure(Guid Definition, string Severity, string Message, IReadOnlyList<WriteElement> Elements, WriteFailureFate Fate, string? Resolution);

[Description("What one observed change named. Added and Modified are read while the elements are live. A deleted element is gone by then, so it has its numeric id only.")]
public sealed record ObservedIds(IReadOnlyList<WriteElement> Added, IReadOnlyList<WriteElement> Modified, IReadOnlyList<long> Deleted);

public sealed record ObservedChange(
    string DocumentTitle, IReadOnlyList<string> Transactions, int Added, int Modified, int Deleted, bool Contained) {
    public ObservedIds? Ids { get; init; }
    public string? DocumentKey { get; init; }
    public string? OpenId { get; init; }
    public (long Mark, string Name)? UndoGroup { get; init; }
    public bool RolledBack { get; init; }
}

[Description("Elements of one kind of change. Elements holds at most 2,000 and Total counts them all. Unknown counts those the change feed could not name: each is in Total, and is listed with a null UniqueId when it is within the 2,000.")]
public sealed record WriteElements(IReadOnlyList<WriteElement> Elements, int Total, int Unknown);

[Description("Observed transactions and element counts in another document. A null Kept means the final state is uncertain.")]
public sealed record OtherDocumentChange(string? DocumentKey, string? OpenId, string Title, List<string> Transactions,
    int Added, int Modified, int Deleted, bool? Kept);

[Description("The local record of what one request changed in its target document. Added and modified elements are named as each change happened; a deleted element is named from an earlier change in the same request or from the SDK change feed of the opening, and counted unknown otherwise. Elements added and then deleted inside the request are in neither list. Kept is true when the changes are in the model, false after a confirmed rollback and null when that could not be confirmed. Gap is true when the feed missed part of the request, or the model was synchronized or saved under a new name inside it: deletions in the missed part stay unknown and nothing is inferred. Failures is what Revit posted to transactions started through the shared helper. Before and After are null when the model state could not be read. Their Basis compares within one opening only: equal means unchanged, and a different one proves nothing because Undo and Redo advance it too. VersionGuid and SaveNumber survive reopening and do not move between saves. OtherDocuments holds what the request changed in any other document, as counts.")]
public sealed record WriteReceipt(
    WriteElements Added,
    WriteElements Modified,
    WriteElements Deleted,
    List<string> Transactions,
    bool? Kept,
    string Summary,
    bool Gap,
    ModelStateRef? Before,
    ModelStateRef? After,
    List<WriteFailure> Failures,
    string? Undo = null,
    string? Ungrouped = null,
    bool Overlapped = false,
    List<OtherDocumentChange>? OtherDocuments = null
);

public static class WriteReceipts {
    public const int Bound = 2000;

    public static bool? Kept(bool uncertain, bool rolledBack, bool committed, bool finished) =>
        uncertain ? null : !rolledBack && (finished || committed);

    public static List<OtherDocumentChange> Others(IEnumerable<ObservedChange> foreign, Func<string?, bool?> kept) =>
        foreign.Select((change, index) => (change, index))
            .GroupBy(item => item.change.OpenId ?? $"unidentified-{item.index}", item => item.change)
            .Select(group => {
                var first = group.First();
                return new OtherDocumentChange(first.DocumentKey, first.OpenId, first.DocumentTitle,
                    group.SelectMany(change => change.Transactions).ToList(), group.Sum(change => change.Added),
                    group.Sum(change => change.Modified), group.Sum(change => change.Deleted), kept(first.OpenId));
            }).ToList();

    public static (WriteElements Added, WriteElements Modified, WriteElements Deleted, bool Gap) Net(
        IEnumerable<ObservedIds> counted, DocumentIntervalSnapshot? feed) {
        var names = new Dictionary<long, string>();
        var gap = feed is not { Complete: true };
        foreach (var step in feed?.Steps ?? []) {
            gap |= !step.Complete || step.Kind is not (DocumentIntervalKind.Edit or DocumentIntervalKind.Saved);
            for (var index = 0; index < step.Deleted.Count && index < step.DeletedUniqueIds.Count; index++)
                if (step.DeletedUniqueIds[index] is { } uniqueId) names[step.Deleted[index]] = uniqueId;
        }
        HashSet<long> added = [], modified = [], deleted = [];
        foreach (var ids in counted) {
            foreach (var element in ids.Added.Concat(ids.Modified))
                if (element.UniqueId is { } uniqueId) names[element.Id] = uniqueId;
            added.UnionWith(ids.Added.Select(element => element.Id));
            modified.UnionWith(ids.Modified.Select(element => element.Id).Where(id => !added.Contains(id)));
            foreach (var id in ids.Deleted) {
                _ = modified.Remove(id);
                if (!added.Remove(id)) _ = deleted.Add(id);
            }
        }
        WriteElements Named(HashSet<long> ids) => new(
            ids.OrderBy(id => id).Take(Bound).Select(id => new WriteElement(id, names.TryGetValue(id, out var name) ? name : null)).ToList(),
            ids.Count, ids.Count(id => !names.ContainsKey(id)));
        return (Named(added), Named(modified), Named(deleted), gap);
    }
}
