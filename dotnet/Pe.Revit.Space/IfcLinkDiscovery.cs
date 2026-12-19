using System.IO;
using Autodesk.Revit.DB;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Space;

/// <summary>
///     Private native discovery outcome for one top-level loaded Revit link.
///     <see cref="PrivateIfcPath" /> is strictly private to in-process Revit discovery and ephemeral
///     <c>ifc-direct.json</c> staging; it MUST NEVER appear in durable snapshots, <c>SourceObservation</c>,
///     public receipts, errors, or logs.
/// </summary>
internal sealed record IfcLinkDiscoveryResult(
    SourceKind Kind,
    string? PrivateIfcPath,
    long FileLength,
    long FileLastWriteUtcTicks,
    string ReasonCode,
    bool IdentityFrameAttested = false
) {
    public static readonly IfcLinkDiscoveryResult NotIfc = new(SourceKind.RevitLink, null, 0, 0, "not-ifc", false);
    public bool IsEligible =>
        this.Kind == SourceKind.IfcLink
        && !string.IsNullOrWhiteSpace(this.PrivateIfcPath)
        && this.IdentityFrameAttested;
}

/// <summary>
///     Narrow native IFC link discovery owned by <c>Pe.Revit.Space</c>.
///     Classifies IFC links strictly from Revit's own external reference APIs
///     (<see cref="ExternalResourceTypes.BuiltInExternalResourceTypes.IFCLink" /> and direct <c>.ifc</c>
///     <see cref="ExternalFileReference" />) and attests whether the loaded link document's internal frame
///     has an unshifted, unrotated identity project location/base point. Never guesses neighboring filenames
///     (never strips <c>.RVT</c>) and never infers IFC identity from <c>Document.Title</c>.
/// </summary>
internal static class IfcLinkDiscovery {
    internal static IfcLinkDiscoveryResult ResolveLink(RevitLinkType? linkType, Document? linkDocument = null) {
        if (linkType is null) return IfcLinkDiscoveryResult.NotIfc;

        // 1. Authoritative Revit API: ExternalResourceReference for BuiltInExternalResourceTypes.IFCLink.
        try {
            var refs = linkType.GetExternalResourceReferences();
            var ifcResourceType = ExternalResourceTypes.BuiltInExternalResourceTypes.IFCLink;
            if (refs is not null
                && refs.TryGetValue(ifcResourceType, out var ifcRef)
                && ifcRef is not null) {
                if (!ifcRef.IsValidReference(ifcResourceType))
                    return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "invalid-reference");
                if (ifcRef.GetResourceVersionStatus() == ResourceVersionStatus.OutOfDate)
                    return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "out-of-date");

                var candidate = ExtractLocalIfcPath(ifcRef);
                if (candidate is null)
                    return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "unresolvable");

                return StatVerifiedLocalIfc(candidate, IsIdentityLinkFrame(linkDocument));
            }
        } catch {
            // Fall through to ExternalFileReference inspection without leaking private paths.
        }

        // 2. Direct local .ifc ExternalFileReference (strictly refusing cloud/server paths and .ifc.RVT guesses).
        try {
            if (linkType.IsExternalFileReference()) {
                var efr = linkType.GetExternalFileReference();
                if (efr is not null
                    && efr.PathType is PathType.Absolute or PathType.Relative) {
                    var absPath = efr.GetAbsolutePath();
                    if (absPath is not null && !absPath.ServerPath) {
                        var visible = ModelPathUtils.ConvertModelPathToUserVisiblePath(absPath);
                        if (!string.IsNullOrWhiteSpace(visible)
                            && visible.EndsWith(".ifc", StringComparison.OrdinalIgnoreCase)) {
                            return StatVerifiedLocalIfc(visible, IsIdentityLinkFrame(linkDocument));
                        }
                    }
                }
            }
        } catch {
            // Conservative fallback to RevitLink.
        }

        return IfcLinkDiscoveryResult.NotIfc;
    }

    /// <summary>
    ///     Independently attests from Revit's own loaded link <see cref="Document" /> whether its internal origin
    ///     is unshifted and unrotated relative to its <see cref="BasePoint" /> (Project Base Point) and
    ///     <see cref="ProjectLocation" />. When Revit reports any non-identity link frame or cannot verify it,
    ///     returns <see langword="false" /> so direct IFC falls back to native Revit instead of guessing a shift.
    /// </summary>
    internal static bool IsIdentityLinkFrame(Document? linkDoc) {
        if (linkDoc is null) return false;
        try {
            var loc = linkDoc.ActiveProjectLocation;
            if (loc is null || !loc.GetTotalTransform().AlmostEqual(Transform.Identity))
                return false;
            var pbp = BasePoint.GetProjectBasePoint(linkDoc);
            if (pbp is null || !pbp.Position.IsAlmostEqualTo(XYZ.Zero))
                return false;
            return true;
        } catch {
            return false;
        }
    }

    /// <summary>Reads Revit's native <see cref="BuiltInParameter.IFC_GUID" /> (or string IfcGUID parameter) on a link element.</summary>
    internal static string? ReadIfcGuid(Element element) {
        var param = element.get_Parameter(BuiltInParameter.IFC_GUID);
        if (param is { StorageType: StorageType.String }) {
            var value = param.AsString();
            if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
        }
        foreach (Parameter pr in element.Parameters) {
            if (pr.StorageType != StorageType.String) continue;
            var name = pr.Definition?.Name;
            if (string.Equals(name, "IfcGUID", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "IFC_GUID", StringComparison.OrdinalIgnoreCase)) {
                var value = pr.AsString();
                if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
            }
        }
        return null;
    }

    private static string? ExtractLocalIfcPath(ExternalResourceReference ifcRef) {
        string? raw = null;
        if (ifcRef.HasValidDisplayPath() && !string.IsNullOrWhiteSpace(ifcRef.InSessionPath))
            raw = ifcRef.InSessionPath;
        if (string.IsNullOrWhiteSpace(raw)) {
            var info = ifcRef.GetReferenceInformation();
            if (info is not null && info.TryGetValue("Path", out var p) && !string.IsNullOrWhiteSpace(p))
                raw = p;
        }
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var trimmed = raw!.Trim();
        // Refuse cloud/server URI schemes and non-.ifc paths (never guess a neighboring .ifc from .ifc.RVT).
        if (trimmed.StartsWith("BIM 360://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("autodeskdocs://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            return null;
        if (!Path.IsPathRooted(trimmed)) return null;
        if (!trimmed.EndsWith(".ifc", StringComparison.OrdinalIgnoreCase)) return null;
        return trimmed;
    }

    private static IfcLinkDiscoveryResult StatVerifiedLocalIfc(string localPath, bool identityFrameAttested) {
        try {
            if (!File.Exists(localPath))
                return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "unresolvable");
            var info = new FileInfo(localPath);
            if (info.Length <= 0)
                return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "unresolvable");
            if (!identityFrameAttested)
                return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, info.Length, info.LastWriteTimeUtc.Ticks, "frame-unattested", false);
            return new IfcLinkDiscoveryResult(SourceKind.IfcLink, info.FullName, info.Length, info.LastWriteTimeUtc.Ticks, "direct", true);
        } catch {
            return new IfcLinkDiscoveryResult(SourceKind.IfcLink, null, 0, 0, "unresolvable");
        }
    }
}
