using Newtonsoft.Json;
using Pe.Shared.Product;
using Pe.Shared.RevitData;
using Pe.Shared.StorageRuntime;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Revit.Space;

/// <summary>Historical observation only. No live document, target, or authority to edit.</summary>
public sealed record HistoricalSweep(DocumentOpenFence? Opening, SpatialEvidence Basis, Vec3[] Points,
    double WidthFt, double HeightFt, double ClearanceFt, IReadOnlyList<SweepSegment> Segments);

/// <summary>Opt-in, local replay of a scoped default surface Sweep. Each receipt addresses one self-contained
/// capture, including partitions in their original order, native float triangles, coverage and resolved rules.
/// Eight captures of at most 32 MiB each, outside all disposable geometry and host caches.</summary>
public static class CorridorHistory {
    internal sealed record Part(Handle?[] Subjects, Tri[] Triangles);
    internal sealed record Inputs(string Rules, DocumentOpenFence? Opening, SpatialEvidence Evidence,
        Vec3[] Points, double WidthFt, double HeightFt, double ClearanceFt, Part[] Parts);
    internal const string Rules = "surface-sweep-v1";
    internal const int Limit = 8;
    private const int MaxBytes = 32 * 1024 * 1024;
    private static string Root => Path.Combine(ProductRuntimeLayout.Current.State.GlobalStatePath, "corridor-history");

    public static string Capture(Document document, IReadOnlyList<XYZ> polyline, double widthFt, double heightFt, double clearanceFt) {
        if (polyline.Count is < 2 or > 256 || !(widthFt > 0 && heightFt > 0 && clearanceFt >= 0))
            throw new ArgumentException("Expected 2–256 points, a positive profile and nonnegative clearance.");
        var points = polyline.Select(p => p.AsVector()).ToArray();
        var path = new SweepPath(points, widthFt, heightFt, clearanceFt);
        var reach = path.Reach.Select(box => box.Select(p => p.AsXyz()).ToArray()).ToArray();
        var world = SpaceWorld.Prepare(document, path.Scope, reach);
        var basis = world.EvidenceFor(world.Partitions, Filter.Default);
        var opening = document.TryGetOpenLifetime(out _, out var fence)
            ? new DocumentOpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch) : null;
        var parts = world.Partitions.Select(p => new Part(p.Prims.Select(row =>
            p.Wants(Filter.Default, row) ? p.HandleFor(row) : null).ToArray(), p.Tris)).ToArray();
        return Keep(Root, new Inputs(Rules, opening, basis, points, widthFt, heightFt, clearanceFt, parts));
    }

    public static HistoricalSweep Replay(string id) => Read(Root, id);

    internal static string Keep(string root, Inputs inputs) {
        if (inputs.Parts.Sum(p => (long)p.Triangles.Length) > 100_000)
            throw new InvalidDataException("Narrow the corridor to at most 100,000 triangles.");
        var bytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(inputs));
        if (bytes.Length > MaxBytes) throw new InvalidDataException("Corridor inputs exceed 32 MiB.");
        var id = Digest(bytes);
        var path = Path.Combine(root, id + ".json");
        try { StoredFile.WriteAtomic(path, bytes); }
        catch (IOException) when (File.Exists(path)) { _ = Read(root, id); }
        foreach (var old in new DirectoryInfo(root).EnumerateFiles("*.json")
                     .Where(f => f.Name != id + ".json").OrderByDescending(f => f.CreationTimeUtc).Skip(Limit - 1))
            old.Delete();
        return id;
    }

    private static string Digest(byte[] bytes) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    internal static HistoricalSweep Read(string root, string id) {
        if (id.Length != 64 || !id.All(Uri.IsHexDigit)) throw new ArgumentException("Invalid corridor receipt.");
        using var file = File.OpenRead(Path.Combine(root, id + ".json"));
        if (file.Length > MaxBytes) throw new InvalidDataException("Oversize retained corridor.");
        using var reader = new BinaryReader(file);
        var bytes = reader.ReadBytes((int)file.Length);
        if (Digest(bytes) != id) throw new InvalidDataException("Damaged corridor capture.");
        var inputs = JsonConvert.DeserializeObject<Inputs>(Encoding.UTF8.GetString(bytes));
        if (inputs is not { Rules: Rules } || inputs.Evidence.Frame != SpatialEvidence.HostInternalFt)
            throw new InvalidDataException("Unknown corridor rules or frame.");
        var path = new SweepPath(inputs.Points, inputs.WidthFt, inputs.HeightFt, inputs.ClearanceFt);
        var trees = inputs.Parts.Select(p => (p.Subjects, Tree: Bvh.Build(p.Triangles))).ToArray();
        var segments = new List<SweepSegment>();
        for (var i = 0; i < path.Segments.Count; i++) {
            SurfaceHit? best = null;
            Handle? subject = null;
            foreach (var (subjects, tree) in trees) {
                var hit = path.Nearest(i, tree, pi => subjects[pi] is not null, out _);
                if (hit is not { } surface || best is { } previous && surface.Gap >= previous.Gap) continue;
                best = surface;
                subject = subjects[surface.Prim];
            }
            segments.Add(new(i, best?.Verdict ?? "UNKNOWN", best is { } h ? Math.Round(h.Gap, 6) : null,
                subject, best?.Point.ToArray(), subject is null ? "none-observed" : "observed", "containment-unsupported"));
        }
        return new(inputs.Opening, inputs.Evidence, inputs.Points, inputs.WidthFt, inputs.HeightFt, inputs.ClearanceFt, segments);
    }
}
