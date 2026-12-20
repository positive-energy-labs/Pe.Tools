using System.IO;
using System.Text;
using System.Threading;
using Newtonsoft.Json;

namespace Pe.Revit.Space;

public static class SpaceGeometryMemory {
    public const string ExtractorVersion = "pe-space-native/1";
    public static Func<string, CancellationToken, byte[]?>? Fetch { get; set; }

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
        var body = JsonConvert.SerializeObject(new {
            revitBuild, extractorVersion = ExtractorVersion, sourceDocumentKey = p.DocumentKey, documentVersion = docVersion,
            openWorksets = session.OpenWorksets, elements = keys.Select(k => new { uniqueId = k.UniqueId, versionGuid = k.VersionGuid, representation = "native-mesh" })
        });
        byte[]? raw;
        try { raw = fetch(body, ct); } catch (OperationCanceledException) { throw; } catch { return 0; }
        if (raw is not { Length: >= 4 }) return 0;
        using var r = new BinaryReader(new MemoryStream(raw, false), Encoding.ASCII);
        var (count, warmed) = (r.ReadInt32(), 0);
        for (var i = 0; i < count && count <= keys.Count && r.BaseStream.Length - r.BaseStream.Position >= 72; i++) {
            ct.ThrowIfCancellationRequested();
            var (idx, sha, len) = (r.ReadInt32(), Encoding.ASCII.GetString(r.ReadBytes(64)), r.ReadInt32());
            if (len <= 0 || len > r.BaseStream.Length - r.BaseStream.Position) break;
            var bytes = r.ReadBytes(len);
            if (idx < 0 || idx >= keys.Count || !SpaceGeometryChunkCodec.TryDecodeVerified(bytes, sha, out var d, out _)
                || d is not { Rows.Length: > 0 } || d.HasCurves || !d.Rows.All(row => row.UniqueId == keys[idx].UniqueId)) continue;
            var key = keys[idx];
            var tris = d.Triangles.Select(t => new Tri { A = Triangle3.Pack(t.A), B = Triangle3.Pack(t.B), C = Triangle3.Pack(t.C), Prim = t.Prim }).ToArray();
            var chunk = new EncodedGeometryChunk(bytes, new(sha.ToLowerInvariant(), bytes.LongLength, key, d.Rows[0].Category, d.Precision, d.Rows.Length, d.Triangles.Length, false, SpaceReplayProtocol.ChunkFormatVersion));
            if (SpaceAcquisitionStore.RecordRemembered(session, key, new(d.Rows, tris, AcquisitionOutcome.Acquired, AcquisitionReason.None), chunk)) warmed++;
        }
        return warmed;
    }
}
