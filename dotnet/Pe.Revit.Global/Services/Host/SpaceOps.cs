using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Document-owned element reads over the operation-owned spatial world. Every spatial question (census, slice,
///     probe, sweep, route, clearance, scene) answers through host `space.query` and the external engine over retained
///     evidence; Revit only acquires (`revit.detail.space-scene`). These two remain as native listings, not questions.
/// </summary>
internal static class SpaceOps {
    [Op("revit.detail.space-status", OpSubject.Document, OpTouches.Metadata, Does = "Read the current change epoch and level elevations without capturing geometry. Geometry is operation-owned; status reports no retained world.", Title = "Get Space World Status", Finds = ["space", "world", "status", "stamp", "sources", "levels"], Cost = OpCost.Cheap)]
    private static StatusAnswer Status(NoRequest _, ProjectDocument document) => SpaceView.Status(document.Value);

    [Op("revit.detail.space-rows", OpSubject.Region, OpTouches.Geometry, Does = "Read element rows intersecting the declared room, space or box region and passing a filter, as parallel arrays with legend lists for category, kind, layer and height role, plus each row's box and triangle count.", Title = "Get Space Rows", Finds = ["space", "rows", "elements", "boxes", "categories"], Cost = OpCost.Expensive)]
    private static RowsAnswer Rows(RowsRequest request, ProjectDocument document) =>
        SpaceView.Rows(document.Value, (request.Filter ?? new FilterRequest()).ToFilter(), request.Region.Resolve(document.Value));
}
