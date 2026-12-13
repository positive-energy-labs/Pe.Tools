namespace Pe.Revit.Space;

public static class SceneReceipts {
    public static SceneReceipt ToReceipt(this SceneMetadata scene) => new(scene.Format, scene.Evidence.Frame,
        scene.Evidence.DocumentKey, scene.Evidence.Revision, scene.Evidence.ObservedAt, scene.Bounds, scene.Triangles,
        scene.Elements.Count, scene.Elements.Count(element => element.Focus), scene.Elements.Count(element => !element.Focus),
        scene.RequestedElementIds.Count, scene.OmittedElements, scene.UnavailableElements.Count, scene.Sources.Count,
        scene.Sources.Count(source => source.State != SceneSourceState.Loaded), scene.DetachedElementIds.Count,
        scene.Phase, scene.Work, scene.Completeness, scene.Levels.ToReceipt());

    internal static SceneLevelReceipt ToReceipt(this SceneLevels levels) => new(
        levels.Planes.Sum(p => p.Members.Count), levels.Planes.Count,
        levels.Planes.Count(p => p.Members.Count > 1), levels.Sources.Count(s => s.Status != "loaded"), levels.Work);
}
