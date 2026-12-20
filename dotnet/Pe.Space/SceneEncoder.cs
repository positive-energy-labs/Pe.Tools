using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using System.Text;

namespace Pe.Space;

public static class SceneEncoder {
    /// <summary>PSC1: UTF-8 metadata padded to four bytes, then unindexed little-endian float32 XYZ triangles.
    /// Both streams remain open. Scene JSON retains explicit nulls, unlike the replay envelope.</summary>
    public static void Write(SceneMetadata metadata, Stream vertices, Stream output) {
        var json = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(metadata, new JsonSerializerSettings {
            ContractResolver = new CamelCasePropertyNamesContractResolver(),
            Converters = [new StringEnumConverter()]
        }));
        using var writer = new BinaryWriter(output, Encoding.UTF8, leaveOpen: true);
        writer.Write(0x31435350);
        writer.Write(json.Length);
        writer.Write(json);
        for (var i = json.Length; i % 4 != 0; i++) writer.Write((byte)0);
        vertices.CopyTo(output);
    }

    public static SceneArtifact Receipt(SceneMetadata metadata, SpaceStagedFile staged) {
        var reference = new SceneArtifactReference(staged.Sha256, $"/pe/space/scenes/{staged.Sha256}/artifact", staged.ByteLength);
        return new SceneArtifact(metadata.ToReceipt(), SceneEvidence.From(metadata.Evidence, reference));
    }

    private static SceneReceipt ToReceipt(this SceneMetadata scene) => new(scene.Format, scene.Evidence.Frame,
        scene.Evidence.DocumentKey, scene.Evidence.Revision, scene.Evidence.ObservedAt, scene.Bounds, scene.Triangles,
        scene.Elements.Count, scene.Elements.Count(element => element.Focus), scene.Elements.Count(element => !element.Focus),
        scene.RequestedElementIds.Count, scene.OmittedElements, scene.UnavailableElements.Count, scene.Sources.Count,
        scene.Sources.Count(source => source.State != SceneSourceState.Loaded), scene.DetachedElementIds.Count,
        scene.Phase, scene.Work, scene.Completeness, scene.Levels.ToReceipt(), scene.Remembered || scene.Work.RememberedHits > 0);

    private static SceneLevelReceipt ToReceipt(this SceneLevels levels) => new(
        levels.Planes.Sum(p => p.Members.Count), levels.Planes.Count,
        levels.Planes.Count(p => p.Members.Count > 1), levels.Sources.Count(s => s.Status != "loaded"), levels.Work);
}
