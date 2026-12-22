namespace Pe.Revit.FamilyFoundry.Snapshots;

using Pe.Shared.RevitData;

public enum SnapshotSource {
    Project,

    FamilyDoc
}

public class CapturedCollection<T> {
    public SnapshotSource Source { get; init; }
    public List<T> Data { get; set; } = [];
    public DateTime CollectedAt { get; init; } = DateTime.Now;

    public bool IsPartial { get; init; }
    public List<RevitDataIssue> Issues { get; init; } = [];
}
