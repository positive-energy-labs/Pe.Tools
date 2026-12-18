namespace Pe.Space;

/// <summary>
///     Single portable owner of pre-iteration spatial capture exclusion classes and their matching
///     <see cref="SpaceCaptureRules" />. Shared between native Revit acquisition (<c>Pe.Revit.Space</c>)
///     and portable replay/coverage tests (<c>Pe.Space</c>).
/// </summary>
public static class SpaceCapturePolicy {
    /// <summary>Element classes that yield zero triangles (lines, datums, views, rooms, non-import view-specific).</summary>
    public static readonly IReadOnlyList<string> TrianglelessClasses = [
        "centre-line",
        "sketch",
        "curtain-grid",
        "separation",
        "origin",
        "non-geometry",
        "view-specific-non-import"
    ];

    /// <summary>Additional obstacle classes previously excluded by the picture-only <c>Plan</c> default.</summary>
    public static readonly IReadOnlyList<string> PictureOnlyExclusionClasses = [
        "cad",
        "beam-system",
        "planting",
        "site",
        "view-specific-import"
    ];

    /// <summary>Classes dropped by <c>SpaceWorld.Prepare</c> (only triangle-less classes).</summary>
    public static readonly IReadOnlyList<string> WorldExcludedClasses = TrianglelessClasses;

    /// <summary>Classes dropped by <c>Scene.Capture</c> (reproducing BASE: triangle-less plus picture-only exclusions).</summary>
    public static readonly IReadOnlyList<string> SceneExcludedClasses = [
        .. TrianglelessClasses,
        .. PictureOnlyExclusionClasses
    ];

    public static bool IncludesInWorld(string elementClass) =>
        !WorldExcludedClasses.Contains(elementClass, StringComparer.OrdinalIgnoreCase);

    public static bool IncludesInScene(string elementClass) =>
        !SceneExcludedClasses.Contains(elementClass, StringComparer.OrdinalIgnoreCase);

    /// <summary>Non-triangleless obstacle classes omitted by <c>Scene.Capture</c> relative to <c>SpaceWorld.Prepare</c>.</summary>
    public static IReadOnlyList<string>? OmittedSceneObstacleClasses() {
        var omitted = SceneExcludedClasses
            .Where(c => !WorldExcludedClasses.Contains(c, StringComparer.OrdinalIgnoreCase))
            .ToArray();
        return omitted.Length == 0 ? null : omitted;
    }

    /// <summary>Builds the <see cref="SpaceCaptureRules" /> stamped on <see cref="SearchedBox" /> by <c>Scene.Capture</c>.
    /// At BASE seam: stamps unrestricted rules (null <see cref="SpaceCaptureRules.ExcludedClasses" />) verbatim.</summary>
    public static SpaceCaptureRules BuildSceneCaptureRules(IReadOnlyList<SourceKind> sources, SpaceDetail detail) =>
        new(
            sources,
            [],
            [PrimKind.Solid, PrimKind.Mesh],
            [],
            [],
            AcquisitionRequested: detail != SpaceDetail.Outline,
            ExcludedClasses: null);
}
