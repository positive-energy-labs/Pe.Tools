using System.ComponentModel;

namespace Pe.Shared.RevitData;

[Description("Inspect one disposable file in a new controlled session. The host derives the path from the request ID.")]
public record CopyInspectionRequest(string Session, bool Family, string Sha256);
public record CopyInspection(string Path, string Sha256, bool Workshared);

public record RevitDocumentSummary(
    string DocumentKey,
    string Title,
    string? Path,
    bool IsFamilyDocument,
    bool IsWorkshared,
    bool IsActive,
    [property: Description("Open with no window. Revit cannot activate it and it has no active view or selection. Document-owned operations can still read it.")]
    bool IsHeadless,
    bool IsModifiable,
    bool IsReadOnly,
    bool IsModelInCloud,
    string? CloudProjectGuid,
    string? CloudModelGuid,
    string? CloudModelUrn
);

public record RevitDocumentSessionContextData(
    bool HasActiveDocument,
    RevitDocumentSummary? ActiveDocument,
    int OpenDocumentCount,
    List<RevitDocumentSummary> OpenDocuments
);
