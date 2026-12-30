using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceSceneOps {
    internal static SceneArtifact Export(SceneRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        if (request.Region is null && request.Bounds is null && request.ElementIds is not { Count: > 0 } && request.UniqueIds is not { Count: > 0 } && request.LinkedFocus is not { Count: > 0 })
            throw new ArgumentException("Choose a region, bounds, or explicit focus elements.");
        return request.Picture
            ? Scene.WritePicture(document.Value, request, cancellationToken)
            : Scene.ReadSlice(document.Value, request, cancellationToken);
    }
}
