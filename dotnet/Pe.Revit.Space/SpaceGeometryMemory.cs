using System.Threading;
using Newtonsoft.Json;

namespace Pe.Revit.Space;

public static class SpaceGeometryMemory {
    private static readonly JsonSerializerSettings WireJson = SpaceReplayProtocol.CreateJsonSettings();
    public static readonly string ExtractorVersion =
        $"pe-space-native/{typeof(SpaceGeometryMemory).Assembly.ManifestModule.ModuleVersionId:N}:{typeof(SpaceGeometryChunkCodec).Assembly.ManifestModule.ModuleVersionId:N}:{SpaceReplayProtocol.ChunkFormatVersion}";
    public static Func<string, CancellationToken, string?>? Fetch { get; set; }

    internal static string? RevitBuildOf(Document d) {
        try { return string.IsNullOrWhiteSpace(d.Application.VersionBuild) ? null : $"{d.Application.VersionNumber}:{d.Application.VersionBuild}"; }
        catch { return null; }
    }

    internal static bool CanRemember(Partition p, out string revitBuild, out string docVersion) {
        (revitBuild, docVersion) = ("", "");
        if (p.Kind == SourceKind.Host || !p.Doc.IsLinked || p.Doc.IsModified || p.Doc.IsModifiable
            || World.SavedDocumentVersion(p.Doc) is not { Length: > 0 } dv || RevitBuildOf(p.Doc) is not { Length: > 0 } rb) return false;
        (revitBuild, docVersion) = (rb, dv);
        return true;
    }

    internal static int WarmLink(Partition p, IEnumerable<Element> elements, CancellationToken ct) {
        if (Fetch is not { } fetch || !CanRemember(p, out var revitBuild, out var docVersion)) return 0;
        var session = p.SessionScope;
        var keys = elements.Where(e => e.VersionGuid != Guid.Empty)
            .Select(e => SpaceAcquisitionStore.KeyOf(p.DocumentKey, e, false))
            .Where(k => k.Representation == RepresentationKind.NativeMesh && !SpaceAcquisitionStore.Contains(session, k)).Distinct().ToList();
        if (keys.Count == 0) return 0;
        var body = JsonConvert.SerializeObject(
            new SpaceLinkMemoryRequest(revitBuild, ExtractorVersion, p.DocumentKey, docVersion, session.OpenWorksets, keys), WireJson);
        SpaceLinkMemoryResponse? reply;
        try { reply = fetch(body, ct) is { Length: > 0 } raw ? JsonConvert.DeserializeObject<SpaceLinkMemoryResponse>(raw, WireJson) : null; }
        catch (OperationCanceledException) { throw; } catch { return 0; }
        if (reply?.Hits is not { Count: > 0 } hits) return 0;
        var warmed = 0;
        foreach (var hit in hits) {
            ct.ThrowIfCancellationRequested();
            if (hit.Index < 0 || hit.Index >= keys.Count || hit.Bytes is not { Length: > 0 }
                || !SpaceGeometryChunkCodec.TryDecodeVerified(hit.Bytes, hit.Sha256, out var d, out _)
                || d is not { Rows.Length: > 0 } || d.HasCurves || !d.Rows.All(row => row.UniqueId == keys[hit.Index].UniqueId)) continue;
            var key = keys[hit.Index];
            var tris = d.Triangles.Select(t => new Tri { A = Triangle3.Pack(t.A), B = Triangle3.Pack(t.B), C = Triangle3.Pack(t.C), Prim = t.Prim }).ToArray();
            var chunk = new EncodedGeometryChunk(hit.Bytes, new(hit.Sha256.ToLowerInvariant(), hit.Bytes.LongLength, key, d.Rows[0].Category, d.Precision, d.Rows.Length, d.Triangles.Length, false, SpaceReplayProtocol.ChunkFormatVersion));
            if (SpaceAcquisitionStore.RecordRemembered(session, key, new(d.Rows, tris, AcquisitionOutcome.Acquired, AcquisitionReason.None), chunk)) warmed++;
        }
        return warmed;
    }
}
