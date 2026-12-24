using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.Product;

namespace Pe.Shared.Scripting.Pods;

public sealed record PodManifest(string Id) {
    public const string DiagnosticStage = "pod-manifest";
    private const long SchemaVersion = 2;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static PodManifest Read(byte[] bytes) {
        JObject root;
        try {
            root = JObject.Parse(StrictUtf8.GetString(bytes).TrimStart('\uFEFF'),
                new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
        } catch (DecoderFallbackException ex) {
            throw Refuse($"pod.json is not valid UTF-8: {ex.Message}");
        } catch (JsonException ex) {
            throw Refuse($"pod.json is not valid JSON: {ex.Message}");
        }

        if (!JToken.DeepEquals(root["schemaVersion"], new JValue(SchemaVersion)))
            throw Refuse($"pod.json schemaVersion must be {SchemaVersion}.");
        if (root["id"] is not JValue { Value: string id } || !ScriptingWorkspaceLayout.IsWorkspaceSlug(id) || id is "pages" or "skills" or "product")
            throw Refuse("pod.json id must be a lowercase workspace slug.");
        return new PodManifest(id);
    }

    private static ArgumentException Refuse(string message) => new(message, DiagnosticStage);
}
