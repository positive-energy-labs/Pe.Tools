using Pe.Revit.Failures;
using PeSdk.Public.Db;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Operations;
using Pe.Revit.Parameters;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Revit.Global.Services.Host;

internal static class ProjectHomeOps {
    internal static ProjectHomeGetData Get(NoRequest _, ProjectDocument project) => Report(project.Value);

    internal static ProjectHomeGetData Set(ProjectHomeSetRequest request, ProjectDocument project, ModelWrite scope) {
        var held = Held(project.Value);
        if (held is null && Central(project.Value) is null)
            throw BridgeOperationExceptions.Conflict("Save this model once before choosing its project folder. An unsaved or detached model has no location to stamp.");
        return Stamp(project.Value, "Set Pe.Tools project home", held?.At(request.Path)
            ?? ProjectStamp.Create(request.Path, ProjectStamp.MintSet(), Central(project.Value)));
    }

    internal static ProjectHomeGetData Answer(ProjectHomeAnswerRequest request, ProjectDocument project, ModelWrite scope) =>
        Stamp(project.Value, "Answer Pe.Tools moved or copy", Held(project.Value) is { } held
            ? held.Answer(request.Answer, Central(project.Value))
            : (null, "this model has no decision set yet; choose its project folder first"));

    private static ProjectStamp? Held(Autodesk.Revit.DB.Document document) =>
        ProjectStamp.Read(OwnerBlobStore.Read(document, ProjectStamp.Owner)).Value;

    private static ProjectHomeGetData Report(Autodesk.Revit.DB.Document document) =>
        ProjectStamp.Report(OwnerBlobStore.Read(document, ProjectStamp.Owner), Central(document), document.Application.Username);

    private static string? Central(Autodesk.Revit.DB.Document document) =>
        document.IsDetached ? null
        : document.IsModelInCloud ? $"{ProjectStamp.CloudPrefix}{document.GetCloudModelPath().GetModelGUID():N}"
        : document.GetDocumentPath();

    private static ProjectHomeGetData Stamp(Autodesk.Revit.DB.Document document, string name, (ProjectStamp? Stamp, string? Error) next) {
        if (document.IsReadOnly || document.ProjectInformation is null)
            throw BridgeOperationExceptions.Conflict("This project cannot write Project Information.");
        if (next.Stamp is not { } stamp) throw BridgeOperationExceptions.BadRequest(next.Error!);
        using var transaction = DocumentTx.Begin(document, name, DocumentTx.RejectErrors, [document.ProjectInformation.Id]);
        OwnerBlobStore.WriteWithoutPreview(document, ProjectStamp.Owner, stamp.ToData());
        var saved = Report(document);
        if (saved.Path != stamp.Path || saved.Set != stamp.Set)
            throw new InvalidOperationException("The project stamp did not read back as written.");
        _ = transaction.CommitOrThrow();
        return saved;
    }
}
