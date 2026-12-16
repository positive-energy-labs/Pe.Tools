namespace Pe.Shared.RevitData;

/// <summary>Wire copy of the SDK <c>DocumentBasis(Key, Source, Fence, Revision)</c>. All four fields together are the
/// reuse key: SDK <c>PeDocumentIdentity.ChangesSince</c> matches the whole record.</summary>
public sealed record DocumentBasisRef(string Key, string Source, DocumentOpenFence Fence, long Revision);

/// <summary>The SDK edit interval one relevance answer covers: every change from <see cref="Before" /> through
/// <see cref="After" />. Families and Space cite the same span for the same edit.</summary>
public sealed record DocumentChangeSpan(DocumentBasisRef Before, DocumentBasisRef After);

public sealed record DocumentChangesRequest(DocumentBasisRef Since);

/// <summary>True only for a complete, empty SDK interval ending at the requested basis.</summary>
public sealed record DocumentChangesData(bool Unchanged);
