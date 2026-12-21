using Pe.Revit.Extensions.FamDocument;

namespace Pe.Revit.FamilyFoundry.Capture;

public class SnapshotCapturePipeline {
    private readonly List<object> _collectors = [];

    public IReadOnlyList<object> Collectors => this._collectors;

    public SnapshotCapturePipeline Add(object collector) {
        if (collector is not IFamilySnapshotCollector and not IProjectSnapshotCollector) {
            throw new ArgumentException(
                "Collector must implement IFamilySnapshotCollector or IProjectSnapshotCollector",
                nameof(collector));
        }

        this._collectors.Add(collector);
        return this;
    }

    public Action<FamilySnapshot, Document, Family> ToProjectCollectorFunc() => (snapshot, projDoc, family) => {
        foreach (var collector in this._collectors) {
            if (collector is IProjectSnapshotCollector pc && pc.ShouldCollect(snapshot))
                pc.Collect(snapshot, projDoc, family);
        }
    };

    public Action<FamilySnapshot, FamilyDocument> ToFamilyDocCollectorFunc() => (snapshot, famDoc) => {
        foreach (var collector in this._collectors) {
            if (collector is IFamilySnapshotCollector fdc && fdc.ShouldCollect(snapshot))
                fdc.Collect(snapshot, famDoc);
        }
    };
}
