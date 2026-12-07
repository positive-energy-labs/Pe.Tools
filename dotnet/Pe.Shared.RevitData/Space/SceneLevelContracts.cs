namespace Pe.Revit.Space;

/// <summary>One placed source, used as the building grouping without inferring buildings from level names.
/// A host or site file can contain several buildings; the member names remain authoritative.</summary>
public sealed record SceneLevelSource(int Source, string? DocumentKey, long? LinkInstanceId, string Name,
    string Status, int? CountedLevels, IReadOnlyList<long> UnavailableLevelIds, string? Reason);
/// <summary>An authored scope box, not an inferred building identity.</summary>
public sealed record SceneLevelScope(long ElementId, string Name);
public sealed record SceneLevelMember(int Source, long ElementId, string UniqueId, string Name,
    double ProjectElevationFt, bool BuildingStory, SceneLevelScope? Scope);
/// <summary>A measured plane in host internal feet. Coincident planes retain every member and source.</summary>
public sealed record SceneLevelPlane(IReadOnlyList<double> Point, IReadOnlyList<double> Normal,
    IReadOnlyList<SceneLevelMember> Members);
public sealed record SceneLevelWork(double NativeMilliseconds, long StartPrivateBytes, long EndPrivateBytes);
public sealed record SceneLevels(IReadOnlyList<SceneLevelSource> Sources, IReadOnlyList<SceneLevelPlane> Planes,
    SceneLevelWork Work);
public sealed record SceneLevelReceipt(int Levels, int Planes, int CoincidentGroups, int UnavailableSources,
    SceneLevelWork Work) {
    internal static SceneLevelReceipt From(SceneLevels levels) => new(
        levels.Planes.Sum(p => p.Members.Count), levels.Planes.Count,
        levels.Planes.Count(p => p.Members.Count > 1), levels.Sources.Count(s => s.Status != "loaded"), levels.Work);
}
