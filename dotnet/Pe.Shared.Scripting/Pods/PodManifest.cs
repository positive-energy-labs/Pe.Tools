using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;
using Pe.Shared.Scripting.Diagnostics;
using Pe.Shared.Scripting.Execution;

namespace Pe.Shared.Scripting.Pods;

public sealed record PodManifest(
    int SchemaVersion,
    string Id,
    string Name,
    string Version,
    string? Description,
    IReadOnlyList<PodEntrypoint> Entrypoints
) {
    public PodModel? For { get; init; }

    /// <summary>
    ///     The mode one run of <paramref name="sourcePath" /> takes, for every door (pods map, contract C1): the
    ///     mode asked for, else the mode pod.json declares, else ReadOnly. An entrypoint declared ReadOnly is a
    ///     read, so a write mode asked of it is refused.
    /// </summary>
    public ScriptPermissionMode ModeFor(string sourcePath, ScriptPermissionMode? asked) {
        var declared = this.Entrypoints.FirstOrDefault(entry =>
            string.Equals(entry.SourcePath, sourcePath, StringComparison.OrdinalIgnoreCase))?.Mode;
        var mode = asked ?? declared ?? ScriptPermissionMode.ReadOnly;
        return declared == ScriptPermissionMode.ReadOnly && mode != ScriptPermissionMode.ReadOnly
            ? throw new ArgumentException($"{sourcePath} is declared ReadOnly in pod.json; it cannot run as {mode}.")
            : mode;
    }
}

public sealed record PodModel(string Title, IReadOnlyList<PodModelProbe> Probes);
public sealed record PodModelProbe(long ElementId, string UniqueId);

public sealed record PodEntrypoint(
    string SourcePath,
    string? Name,
    string? Description,
    // Declared, it is the default for every door, and ReadOnly refuses a caller's write mode (contract C1).
    ScriptPermissionMode? Mode = null,
    string? Icon = null
) {
    /// <summary>
    ///     The mode a person's run takes. Safe is always ReadOnly. Full is the declared mode, so an entrypoint
    ///     declared ReadOnly stays a read and one declared NoTransaction owns its transactions; one that
    ///     declares none runs in one host-owned transaction.
    /// </summary>
    public ScriptPermissionMode RunMode(bool full) =>
        full ? this.Mode ?? ScriptPermissionMode.WriteTransaction : ScriptPermissionMode.ReadOnly;
}

public sealed record PodManifestValidationResult(
    PodManifest? Manifest,
    IReadOnlyList<ScriptDiagnostic> Diagnostics
) {
    public bool Success => this.Manifest is not null && this.Diagnostics.All(diagnostic => diagnostic.Severity != ScriptDiagnosticSeverity.Error);
}

public static class PodManifestValidator {
    public const int CurrentSchemaVersion = 2;
    public const string DiagnosticStage = "pod-manifest";

    private static readonly HashSet<string> TopLevelFields = new(StringComparer.Ordinal) {
        "schemaVersion",
        "id",
        "name",
        "version",
        "description",
        "entrypoints",
        "for",
    };

    private static readonly HashSet<string> EntrypointFields = new(StringComparer.Ordinal) {
        "sourcePath",
        "name",
        "description",
        "mode",
        "icon"
    };

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// <summary>
    ///     The one text decoding of pod.json bytes: strict UTF-8, where a single leading UTF-8 BOM is framing
    ///     (as File.ReadAllText reads it); anything else, a second BOM included, reaches the JSON parser.
    ///     Callers keep the original bytes for hashes and receipts; nothing here rewrites them.
    /// </summary>
    public static PodManifestValidationResult ValidateUtf8(byte[] bytes) {
        if (bytes is null)
            throw new ArgumentNullException(nameof(bytes));
        var offset = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        string json;
        try {
            json = StrictUtf8.GetString(bytes, offset, bytes.Length - offset);
        } catch (DecoderFallbackException ex) {
            return new PodManifestValidationResult(null, [ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json is not valid UTF-8: {ex.Message}")]);
        }
        return ValidateJson(json);
    }

    public static PodManifestValidationResult ValidateJson(string json) {
        if (json is null)
            throw new ArgumentNullException(nameof(json));

        var diagnostics = new List<ScriptDiagnostic>();

        JObject root;
        try {
            root = JObject.Parse(json, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
        } catch (JsonException ex) {
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json is not valid JSON: {ex.Message}"));
            return new PodManifestValidationResult(null, diagnostics);
        }

        AddUnknownFieldDiagnostics(root, TopLevelFields, diagnostics, "pod.json");

        var schemaVersion = ReadRequiredInteger(root, "schemaVersion", diagnostics);
        if (schemaVersion.HasValue && schemaVersion.Value != CurrentSchemaVersion)
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json schemaVersion must be {CurrentSchemaVersion}."));

        var id = ReadIdentityString(root, "id", diagnostics);
        if (id is not null && (!ScriptingWorkspaceLayout.IsWorkspaceSlug(id) || id is "pages" or "skills" or "product"))
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json id must be a lowercase workspace slug."));

        var name = ReadRequiredString(root, "name", diagnostics);
        var version = ReadRequiredString(root, "version", diagnostics);
        var description = ReadOptionalString(root, "description", diagnostics);
        var entrypoints = ReadEntrypoints(root, diagnostics);
        var model = ReadModel(root, diagnostics);

        if (diagnostics.Any(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error))
            return new PodManifestValidationResult(null, diagnostics);

        return new PodManifestValidationResult(
            new PodManifest(
                schemaVersion!.Value,
                id!,
                name!,
                version!,
                description,
                entrypoints
            ) { For = model },
            diagnostics
        );
    }

    private static void AddUnknownFieldDiagnostics(JObject obj, HashSet<string> knownFields, List<ScriptDiagnostic> diagnostics, string owner) {
        foreach (var property in obj.Properties()) {
            if (!knownFields.Contains(property.Name))
                diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"Unknown field '{property.Name}' in {owner}."));
        }
    }

    private static PodModel? ReadModel(JObject root, List<ScriptDiagnostic> diagnostics) {
        if (root["for"] is null) return null;
        if (root["for"] is not JObject model) {
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json field 'for' must be an object."));
            return null;
        }
        AddUnknownFieldDiagnostics(model, new(StringComparer.Ordinal) { "title", "probes" }, diagnostics, "for");
        var title = ReadRequiredString(model, "title", diagnostics);
        if (model["probes"] is not JArray { Count: > 0 } probes) {
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json for.probes must be a non-empty array."));
            return null;
        }
        var result = new List<PodModelProbe>();
        foreach (var token in probes) {
            if (token is not JObject probe) {
                diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json for.probes entries must be objects."));
                continue;
            }
            AddUnknownFieldDiagnostics(probe, new(StringComparer.Ordinal) { "elementId", "uniqueId" }, diagnostics, "for.probes");
            var uniqueId = ReadRequiredString(probe, "uniqueId", diagnostics);
            if (probe["elementId"] is not { Type: JTokenType.Integer } id ||
                !long.TryParse(id.ToString(), out var elementId) || elementId <= 0 || elementId > 9007199254740991L) {
                diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json for.probes elementId must be a positive safe integer."));
                continue;
            }
            if (uniqueId is not null) result.Add(new(elementId, uniqueId));
        }
        return title is null ? null : new(title, result);
    }

    private static int? ReadRequiredInteger(JObject root, string fieldName, List<ScriptDiagnostic> diagnostics) {
        var token = root[fieldName];
        if (token is null) {
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json is missing required field '{fieldName}'."));
            return null;
        }

        if (token.Type == JTokenType.Integer)
            return token.Value<int>();

        diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json field '{fieldName}' must be an integer."));
        return null;
    }

    private static string? ReadRequiredString(JObject root, string fieldName, List<ScriptDiagnostic> diagnostics) {
        var value = ReadOptionalString(root, fieldName, diagnostics);
        if (string.IsNullOrWhiteSpace(value))
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json is missing required field '{fieldName}'."));
        return string.IsNullOrWhiteSpace(value) ? null : value;
    }

    private static string? ReadOptionalString(JObject root, string fieldName, List<ScriptDiagnostic> diagnostics) {
        var token = root[fieldName];
        if (token is null || token.Type == JTokenType.Null)
            return null;

        if (token.Type == JTokenType.String) {
            var value = token.Value<string>()?.Trim();
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }

        diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json field '{fieldName}' must be a string."));
        return null;
    }

    private static IReadOnlyList<PodEntrypoint> ReadEntrypoints(JObject root, List<ScriptDiagnostic> diagnostics) {
        var token = root["entrypoints"];
        if (token is null || token.Type == JTokenType.Null)
            return [];

        if (token is not JArray array) {
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, "pod.json field 'entrypoints' must be an array."));
            return [];
        }

        var entrypoints = new List<PodEntrypoint>();
        var sourcePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < array.Count; index++) {
            if (array[index] is not JObject obj) {
                diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json entrypoints[{index}] must be an object."));
                continue;
            }

            AddUnknownFieldDiagnostics(obj, EntrypointFields, diagnostics, $"entrypoints[{index}]");
            var sourcePath = ReadIdentityString(obj, "sourcePath", diagnostics);
            if (sourcePath is not null) {
                try {
                    var normalized = ScriptingSourcePath.NormalizeWorkspaceSourcePath(sourcePath, "Pod entrypoint source path");
                    if (sourcePath.Length > 1024 || normalized != sourcePath || sourcePath.Normalize() != sourcePath || sourcePath.IndexOfAny(['%', '#', '\u007f']) >= 0 ||
                        sourcePath.Split('/').Any(segment => segment.Trim() != segment || segment.EndsWith(".", StringComparison.Ordinal) ||
                            System.Text.RegularExpressions.Regex.IsMatch(segment, @"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", System.Text.RegularExpressions.RegexOptions.IgnoreCase)))
                        throw new ArgumentException("Pod entrypoint source path must use its exact portable path.");
                    if (!sourcePaths.Add(sourcePath))
                        diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"Duplicate pod entrypoint sourcePath '{sourcePath}'."));
                } catch (ArgumentException ex) {
                    diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, ex.Message));
                    sourcePath = null;
                }
            }

            var name = ReadOptionalString(obj, "name", diagnostics);
            var description = ReadOptionalString(obj, "description", diagnostics);
            ScriptPermissionMode? mode = null;
            if (ReadOptionalString(obj, "mode", diagnostics) is { } declared) {
                if (Enum.TryParse<ScriptPermissionMode>(declared, out var parsed) && Enum.GetName(typeof(ScriptPermissionMode), parsed) == declared)
                    mode = parsed;
                else
                    diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json entrypoints[{index}] mode must be ReadOnly, WriteTransaction or NoTransaction."));
            }
            string? icon = null;
            if (obj["icon"] is { } iconToken) {
                try {
                    if (iconToken.Type != JTokenType.String)
                        throw new ArgumentException("Expected a string.");
                    icon = ScriptPodSourceNormalizer.ValidateMemberPath(iconToken.Value<string>()!);
                } catch (ArgumentException ex) {
                    diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json entrypoints[{index}] icon must be a portable Pod member path. {ex.Message}"));
                }
            }
            if (sourcePath is not null)
                entrypoints.Add(new PodEntrypoint(sourcePath, name, description, mode, icon));
        }

        return entrypoints;
    }

    private static string? ReadIdentityString(JObject root, string fieldName, List<ScriptDiagnostic> diagnostics) {
        var value = ReadRequiredString(root, fieldName, diagnostics);
        if (value is not null && root[fieldName]!.Value<string>() != value)
            diagnostics.Add(ScriptDiagnosticFactory.Error(DiagnosticStage, $"pod.json field '{fieldName}' must use its exact spelling."));
        return value;
    }
}
