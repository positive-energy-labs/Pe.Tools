using System.Numerics;
using System.Security.Cryptography;
using System.Text.Json;

namespace Pe.Space.Engine;

internal static class Psc1Loader {
    internal static WorldGeometry Load(string path, string? checksum, long budget) {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        using var reader = new BinaryReader(file);
        if (file.Length < 8 || reader.ReadInt32() != 0x31435350) throw new InvalidDataException("Invalid PSC1 header.");
        var name = Path.GetFileNameWithoutExtension(path);
        checksum ??= name.Length == 64 && name.All(Uri.IsHexDigit) ? name : null;
        if (checksum is not null) {
            file.Position = 0;
            var digest = Convert.ToHexString(SHA256.HashData(file));
            if (!digest.Equals(checksum, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("PSC1 checksum mismatch.");
            file.Position = 4;
        }
        var metadataBytes = reader.ReadInt32();
        var padding = (4 - metadataBytes % 4) % 4;
        var payloadBytes = file.Length - 8 - metadataBytes - padding;
        if (metadataBytes <= 0 || metadataBytes > 64 << 20 || payloadBytes < 0 || payloadBytes % 36 != 0)
            throw new InvalidDataException("Invalid PSC1 lengths.");
        if (metadataBytes > budget || payloadBytes > budget) throw new EngineException(413, "world-exceeds-budget");
        using var metadata = JsonDocument.Parse(reader.ReadBytes(metadataBytes));
        var scene = metadata.RootElement;
        if (scene.GetProperty("format").GetString() != "space-scene-v6") throw new InvalidDataException("Expected PSC1 v6.");
        var triangleCount = scene.GetProperty("triangles").GetInt32();
        if (triangleCount * 36L != payloadBytes || reader.ReadBytes(padding).Any(b => b != 0))
            throw new InvalidDataException("Invalid PSC1 mesh payload.");

        var rows = new Dictionary<string, List<ElementGeometry>>(StringComparer.Ordinal);
        var scope = Wire.Bounds(scene.GetProperty("bounds"));
        var complete = scene.GetProperty("completeness").GetProperty("complete").GetBoolean();
        long estimated = 0;
        long nextVertex = 0;
        foreach (var row in scene.GetProperty("elements").EnumerateArray()) {
            var handle = row.GetProperty("handle");
            var document = Wire.OptionalString(handle, "documentKey");
            var link = Wire.OptionalString(handle, "linkInstanceUniqueId");
            var placement = link ?? Wire.Optional(handle, "linkInstanceId")?.ToString();
            var unique = Wire.OptionalString(handle, "uniqueId");
            var id = handle.GetProperty("elementId").GetInt64();
            var key = Wire.PlacedKey(document, placement, unique ?? id.ToString(System.Globalization.CultureInfo.InvariantCulture));
            var bounds = Wire.Bounds(row.GetProperty("bounds"));
            var kind = Wire.OptionalString(handle, "kind");
            var first = row.GetProperty("firstVertex").GetInt32();
            var count = row.GetProperty("vertexCount").GetInt32();
            if (count < 0 || count % 3 != 0 || nextVertex != first || nextVertex + count > triangleCount * 3L)
                throw new InvalidDataException("Invalid PSC1 mesh range.");
            nextVertex += count;
            var representation = row.GetProperty("representation").GetString();
            var triangles = representation switch {
                "mesh" when count > 0 => ReadMesh(reader, count / 3),
                "run" when count == 0 => ReadRun(row.GetProperty("run")),
                "oriented-box" when count == 0 => ReadBox(row.GetProperty("orientedBox")),
                _ => throw new InvalidDataException("Invalid PSC1 representation.")
            };
            if (representation == "oriented-box" || representation == "run"
                && row.GetProperty("run").GetProperty("shape").GetString() != "rectangular") complete = false;
            if (string.Equals(kind, "Curve2D", StringComparison.OrdinalIgnoreCase)) continue;
            var element = new ElementGeometry(key, id, Wire.OptionalString(handle, "category") ?? "", triangles, bounds,
                unique, document, link);
            estimated += element.IdentityBytes + triangles.Length * 36L;
            if (estimated > budget) throw new EngineException(413, "world-exceeds-budget");
            if (!rows.TryGetValue(key, out var group)) rows.Add(key, group = []);
            group.Add(element);
        }
        if (file.Position != file.Length) throw new InvalidDataException("Unclaimed PSC1 geometry.");
        return new WorldGeometry(rows.Values.Select(Merge).ToArray(), complete, scope, triangleCount);

        static ElementGeometry Merge(List<ElementGeometry> rows) {
            if (rows.Count == 1) return rows[0];
            return rows[0] with {
                Triangles = rows.SelectMany(r => r.Triangles).ToArray(),
                DeclaredBounds = rows.Aggregate(Aabb.Empty, (bounds, row) => bounds.Union(row.DeclaredBounds!.Value))
            };
        }
    }

    private static Tri[] ReadMesh(BinaryReader reader, int count) {
        var triangles = new Tri[count];
        for (var i = 0; i < count; i++) triangles[i] = new Tri(ReadVertex(reader), ReadVertex(reader), ReadVertex(reader));
        return triangles;
    }

    internal static Vector3 ReadVertex(BinaryReader reader) =>
        FiniteVertex(new Vector3(reader.ReadSingle(), reader.ReadSingle(), reader.ReadSingle()));

    internal static Vector3 FiniteVertex(Vector3 vertex) {
        if (!float.IsFinite(vertex.X) || !float.IsFinite(vertex.Y) || !float.IsFinite(vertex.Z))
            throw new InvalidDataException("Non-finite triangle vertex.");
        return vertex;
    }

    private static Tri[] ReadBox(JsonElement box) {
        var center = Wire.Point(box.GetProperty("center")).ToVertex();
        var axes = new[] { "axisX", "axisY", "axisZ" }.Select(a => Unit(Wire.Point(box.GetProperty(a)).ToVertex())).ToArray();
        var size = Wire.Point(box.GetProperty("halfSize")).ToVertex();
        if (Math.Min(size.X, Math.Min(size.Y, size.Z)) <= 0) throw new InvalidDataException("Invalid PSC1 box size.");
        var corners = Rectangle(axes[0], axes[1], size.X, size.Y);
        return Prism(corners, center - size.Z * axes[2], center + size.Z * axes[2]);
    }

    private static Tri[] ReadRun(JsonElement run) {
        var from = Wire.Point(run.GetProperty("start")).ToVertex();
        var to = Wire.Point(run.GetProperty("end")).ToVertex();
        var along = Unit(to - from);
        var cross = Wire.Point(run.GetProperty("crossSectionXAxis")).ToVertex();
        var x = Unit(cross - along * Vector3.Dot(cross, along));
        var y = Unit(Vector3.Cross(along, x));
        var shape = run.GetProperty("shape").GetString();
        var width = (float)(Wire.Optional(run, "widthFt") ?? run.GetProperty("diameterFt")).GetDouble();
        var height = (float)(Wire.Optional(run, "heightFt") ?? run.GetProperty("diameterFt")).GetDouble();
        if (!float.IsFinite(width) || !float.IsFinite(height) || width <= 0 || height <= 0)
            throw new InvalidDataException("Invalid PSC1 run section.");
        if (shape == "rectangular") return Prism(Rectangle(x, y, width * 0.5f, height * 0.5f), from, to);
        var segments = run.GetProperty("radialSegments").GetInt32();
        var growth = run.GetProperty("radialOverdrawFraction").GetDouble();
        if (shape is not ("oval" or "round") || segments is < 4 or > 128 || segments % 2 != 0
            || !double.IsFinite(growth) || growth < 0 || growth > 1)
            throw new InvalidDataException("Invalid PSC1 radial section.");
        var radius = (float)(Math.Min(width, height) * 0.5 * (1 + growth));
        var shift = shape == "oval" ? Math.Abs(width - height) * 0.5f : 0;
        var major = width >= height ? x : y;
        var minor = width >= height ? y : -x;
        var count = shift > 0 ? segments + 2 : segments;
        var ring = new Vector3[count];
        for (var i = 0; i < count; i++) {
            var firstHalf = i <= segments / 2;
            var angle = shift == 0 ? i * (2 * Math.PI / segments)
                : ((firstHalf ? i : i - 1) * (2 * Math.PI / segments)) - Math.PI / 2;
            ring[i] = major * ((float)Math.Cos(angle) * radius + (firstHalf ? shift : -shift))
                + minor * ((float)Math.Sin(angle) * radius);
        }
        return Prism(ring, from, to);
    }

    private static Vector3[] Rectangle(Vector3 x, Vector3 y, float width, float height) =>
        [-width * x - height * y, width * x - height * y, width * x + height * y, -width * x + height * y];

    private static Vector3 Unit(Vector3 v) => FiniteVertex(Vector3.Normalize(v));

    private static Tri[] Prism(Vector3[] ring, Vector3 from, Vector3 to) {
        var triangles = new List<Tri>(ring.Length * 4 - 4);
        for (var i = 0; i < ring.Length; i++) {
            var next = (i + 1) % ring.Length;
            var a = FiniteVertex(from + ring[i]);
            var b = FiniteVertex(from + ring[next]);
            var c = FiniteVertex(to + ring[next]);
            var d = FiniteVertex(to + ring[i]);
            triangles.Add(new Tri(a, b, c));
            triangles.Add(new Tri(a, c, d));
            if (i > 0 && next > 0) {
                triangles.Add(new Tri(from + ring[0], b, a));
                triangles.Add(new Tri(to + ring[0], d, c));
            }
        }
        return triangles.ToArray();
    }
}
