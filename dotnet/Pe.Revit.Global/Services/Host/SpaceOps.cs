using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceOps {
    [Op("revit.detail.space-status", OpSubject.Document, OpTouches.Metadata, Does = "Read the current change epoch and level elevations without capturing geometry. Geometry is operation-owned; status reports no retained world.", Title = "Check levels and whether the building picture is current", Finds = ["level elevations", "levels", "is the geometry current", "space status"], Cost = OpCost.Cheap)]
    private static StatusAnswer Status(NoRequest _, ProjectDocument document) => SpaceView.Status(document.Value);

    [Op("revit.detail.space-rows", OpSubject.Region, OpTouches.Geometry, Does = "Read element rows intersecting the declared room, space or box region and passing a filter, as parallel arrays with legend lists for category, kind, layer and height role, plus each row's box and triangle count.", Title = "List elements in a room or box of space", Finds = ["what is in this room", "elements in a region", "what is here", "inside this space", "near this point"], Cost = OpCost.Expensive)]
    private static RowsAnswer Rows(RowsRequest request, ProjectDocument document) =>
        SpaceView.Rows(document.Value, (request.Filter ?? new FilterRequest()).ToFilter(), request.Region.Resolve(document.Value));
}
