using Pe.Revit.Operations;
using Pe.Revit.Parameters;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Revit.Global.Services.Host;

internal static class ProjectHomeOps {
    [NativeHome("projectHome")]
    private static readonly OwnerDescriptor Owner = ProjectHomePointer.Owner;

    [Op("project.home.get", OpSubject.Document, OpTouches.Metadata,
        Does = "Read the stored shared-drive project home pointer from Project Information.",
        Title = "Get Project Home", Finds = ["project", "home", "folder"], Cost = OpCost.Bounded)]
    private static ProjectHomeGetData Get(NoRequest _, ProjectDocument project) =>
        new(ProjectHomePointer.Read(OwnerBlobStore.Read(project.Value, Owner)).Value?.Path);

    [Op("project.home.set", OpSubject.Document, OpTouches.Metadata, Writes = ["projectHome"],
        Does = "Assign the selected shared-drive project folder to the exact open project model. Returns the stored path from Project Information.",
        Title = "Set Project Home", Finds = ["project", "home", "folder", "toolbar"], Actor = OpActor.Any, Cost = OpCost.Mutation)]
    private static ProjectHomeSetData Set(ProjectHomeSetRequest request, ProjectDocument project, ModelWrite scope) {
        var document = project.Value;
        if (document.IsReadOnly || document.ProjectInformation is null)
            throw BridgeOperationExceptions.Conflict("This project cannot write Project Information.");
        var (pointer, error) = ProjectHomePointer.Create(request.Path);
        if (pointer is null) throw BridgeOperationExceptions.BadRequest(error!);
        return scope.Transact("Set Pe.Tools project home", () => {
            var changed = OwnerBlobStore.WriteWithoutPreview(document, Owner, pointer.ToData());
            var saved = ProjectHomePointer.Read(OwnerBlobStore.Read(document, Owner)).Value;
            if (saved?.Path != pointer.Path)
                throw new InvalidOperationException("The project home did not read back as written.");
            return new ProjectHomeSetData(saved.Path, changed);
        });
    }
}
