using System.IO;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;

namespace Pe.Revit.Space;

/// <summary>An exported space scene as SweepCore sources: one per host/link placement, plus the scene's own evidence.</summary>
internal sealed record Psc1Scene(IReadOnlyList<Verbs.ManagedSource> Sources, SpatialEvidence Evidence, Aabb Bounds, int Triangles);

/// <summary>
///     Reads a PSC1 <c>space-scene-v6</c> artifact (int32 magic, int32 JSON length, camelCase metadata JSON padded to 4
///     bytes, then 9 little-endian float32 per triangle in host feet) without Revit, so routing and sweeps can run on
///     real exported geometry in tests. Evidence comes from the file unchanged: unloaded links keep coverage incomplete.
/// </summary>
internal static class Psc1SceneReader {
    public const int Magic = 0x31435350;
    public const string Format = "space-scene-v6";

    private static readonly JsonSerializer Json = JsonSerializer.Create(new JsonSerializerSettings {
        ContractResolver = new CamelCasePropertyNamesContractResolver(),
        Converters = [new StringEnumConverter()]
    });

    public static Psc1Scene Read(string path) {
        var bytes = File.ReadAllBytes(path);
        if (bytes.Length < 8 || BitConverter.ToInt32(bytes, 0) != Magic) throw new InvalidDataException($"{path} is not a PSC1 scene.");
        var jsonLength = BitConverter.ToInt32(bytes, 4);
        var meta = JObject.Parse(Encoding.UTF8.GetString(bytes, 8, jsonLength));
        if ((string?)meta["format"] != Format) throw new InvalidDataException($"{path} is {(string?)meta["format"]}, expected {Format}.");
        var vertexBase = 8 + jsonLength + (4 - (8 + jsonLength) % 4) % 4;
        var triangles = (int)meta["triangles"]!;
        if (bytes.Length - vertexBase != triangles * 36L)
            throw new InvalidDataException($"{path} holds {bytes.Length - vertexBase} vertex bytes for {triangles} triangles.");

        // The summary is derived from the raw lists; drop it so HasCompleteCoverage reads the lists themselves.
        var evidenceToken = (JObject)meta["evidence"]!.DeepClone();
        evidenceToken.Remove("summary");
        evidenceToken.Remove("geometryCost");
        var evidence = evidenceToken.ToObject<SpatialEvidence>(Json)!;

        var sources = new List<Verbs.ManagedSource>();
        foreach (var group in meta["elements"]!.Cast<JObject>().GroupBy(e => (string?)e["handle"]!["linkInstanceUniqueId"] ?? "")) {
            var first = group.First()["handle"]!;
            var documentKey = (string)first["documentKey"]!;
            var linkUid = (string?)first["linkInstanceUniqueId"];
            var source = sources.Count;
            var kind = linkUid is null ? SourceKind.Host
                : documentKey.IndexOf(".ifc", StringComparison.OrdinalIgnoreCase) >= 0 ? SourceKind.IfcLink : SourceKind.RevitLink;
            var prims = new List<PrimRow>();
            var starts = new List<int>();
            var tris = new List<Tri>();
            foreach (var e in group) {
                var h = e["handle"]!;
                starts.Add(tris.Count);
                var firstTri = (int)e["firstVertex"]! / 3;
                var count = (int)e["vertexCount"]! / 3;
                for (var t = firstTri; t < firstTri + count; t++) {
                    var o = vertexBase + t * 36;
                    var tri = new Tri {
                        A = new Vector3(BitConverter.ToSingle(bytes, o), BitConverter.ToSingle(bytes, o + 4), BitConverter.ToSingle(bytes, o + 8)),
                        B = new Vector3(BitConverter.ToSingle(bytes, o + 12), BitConverter.ToSingle(bytes, o + 16), BitConverter.ToSingle(bytes, o + 20)),
                        C = new Vector3(BitConverter.ToSingle(bytes, o + 24), BitConverter.ToSingle(bytes, o + 28), BitConverter.ToSingle(bytes, o + 32)),
                        Prim = prims.Count,
                    };
                    if (!tri.IsDegenerate) tris.Add(tri); // ingest drops these too: zero area is a NaN in closest-point math
                }

                prims.Add(new PrimRow(source, (long)h["elementId"]!, (string?)h["uniqueId"] ?? "", (string?)h["category"] ?? "",
                    (PrimKind)Enum.Parse(typeof(PrimKind), (string)h["kind"]!, true), e["bounds"]!.ToObject<Aabb>(Json),
                    tris.Count - starts[^1],
                    HeightRole: (HeightRole)Enum.Parse(typeof(HeightRole), (string?)h["heightRole"] ?? "None", true)));
            }

            starts.Add(tris.Count);
            var triArray = tris.ToArray();
            sources.Add(new Verbs.ManagedSource(source, kind, documentKey, new Placement(evidence.DocumentKey, linkUid),
                (long?)first["linkInstanceId"], linkUid, prims.ToArray(), triArray, starts.ToArray(), Bvh.Build(triArray)));
        }

        return new Psc1Scene(sources, evidence, meta["bounds"]!.ToObject<Aabb>(Json), triangles);
    }
}
