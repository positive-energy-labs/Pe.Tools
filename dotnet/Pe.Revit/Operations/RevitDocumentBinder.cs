using Autodesk.Revit.DB;
using Pe.Shared.HostContracts.Run;

namespace Pe.Revit.Operations;

public sealed class RevitDocumentBinder : ICsDocumentBinder {
    public static readonly RevitDocumentBinder Instance = new();

    public object? BindDocument(CsMemberDocumentKind kind, Type parameterType, object? rawDocument) {
        if (kind == CsMemberDocumentKind.None)
            return null;

        var document = rawDocument as Document;
        CsMemberDocumentGate.Require(kind, document is not null, document?.IsFamilyDocument == true);

        if (parameterType == typeof(Document))
            return document!;
        if (parameterType == typeof(RevitDocument))
            return new RevitDocument(document!);
        if (parameterType == typeof(ProjectDocument))
            return new ProjectDocument(document!);
        if (parameterType == typeof(FamilyDocument))
            return new FamilyDocument(document!);

        throw new InvalidOperationException(
            $"Unsupported Revit document parameter type '{parameterType.FullName}'.");
    }
}
