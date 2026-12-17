using System.Buffers.Binary;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SceneEncoderTests {
    [Test]
    public void OneTriangleRoundTripsAtEveryMetadataAlignment() {
        var bounds = new Aabb(0, 0, 0, 1, 1, 0);
        var evidence = new SpatialEvidence("doc", 1, DateTime.UnixEpoch, SpatialEvidence.HostInternalFt,
            new([SourceKind.Host], [], [PrimKind.Mesh], [], []), [], [], []);
        var element = new SceneElement(new("doc", 1, "uid", null, "Ducts", PrimKind.Mesh),
            0, 3, bounds, true, null, SceneRepresentation.Mesh, null);
        var scene = new SceneMetadata("space-scene-v6", evidence, bounds, 1, [element], [1], 0, [], "focus", [],
            new(1, 1, 1, 0), new(true, null, 0, null), [], new([], [], new(0, 0, 0)));
        var alignments = new HashSet<int>();
        for (var i = 0; i < 4; i++) {
            using var vertices = new MemoryStream();
            using var writer = new BinaryWriter(vertices, Encoding.UTF8, true);
            foreach (var xyz in new float[] { 0, 0, 0, 1, 0, 0, 0, 1, 0 }) writer.Write(xyz);
            vertices.Position = 0;
            using var output = new MemoryStream();
            SceneEncoder.Write(scene with { Phase = "é" + new string('x', i) }, vertices, output);
            var bytes = output.ToArray();
            Assert.That(bytes[..4], Is.EqualTo("PSC1"u8.ToArray()));
            var length = BinaryPrimitives.ReadInt32LittleEndian(bytes.AsSpan(4));
            var start = (8 + length + 3) & ~3;
            alignments.Add(start - 8 - length);
            Assert.That(bytes[(8 + length)..start], Is.All.Zero);
            Assert.That(Convert.ToHexString(bytes[start..]),
                Is.EqualTo("0000000000000000000000000000803F0000000000000000000000000000803F00000000"));
            var json = Encoding.UTF8.GetString(bytes, 8, length);
            Assert.That(json, Does.Contain("\"representation\":\"mesh\"").And.Contain("\"deferredCandidates\":null"));
            var decoded = JsonConvert.DeserializeObject<SceneMetadata>(json)!;
            Assert.That(decoded.Elements.Single(), Is.EqualTo(element));
            Assert.That(decoded.Phase, Is.EqualTo("é" + new string('x', i)));
            using var copy = new MemoryStream();
            SceneEncoder.Write(decoded, new MemoryStream(bytes[start..]), copy);
            Assert.That(copy.ToArray(), Is.EqualTo(bytes));
        }
        Assert.That(alignments, Is.EquivalentTo(new[] { 0, 1, 2, 3 }));
    }
}
