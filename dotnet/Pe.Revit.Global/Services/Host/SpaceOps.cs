using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceOps {
    internal static StatusAnswer Status(NoRequest _, ProjectDocument document) => SpaceView.Status(document.Value);
}
