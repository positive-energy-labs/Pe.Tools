using Autodesk.Revit.DB;
using Pe.Revit.Extensions.Id;
using Pe.Shared.RevitData;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Pe.Shared.StorageRuntime.Json;
using Serilog;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
#if NET8_0_OR_GREATER
using System.Text.Json;
using System.Text.Json.Nodes;
#else
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
#endif

namespace Pe.Revit.Global.Services.Aps;

public static class ParametersServiceCache {
    private const string CacheFilename = "parameters-service-cache";

    public static async Task<ParametersServiceCacheData> RefreshAsync() {
        var globalState = StorageClient.Default.Global().State();
        var cache = globalState.Json<ParametersApi.Parameters>(CacheFilename, StoredPolicy.Discard, "APS parameter cache");
        var cacheFilePath = ((JsonReader<ParametersApi.Parameters>)cache).FilePath;

        var tokenProvider = new CacheParametersServiceSettings();
        var accessToken = AcquireParameterServiceAccessToken();
        var parameters = await CreateParametersClient(accessToken, tokenProvider)
            .GetParameters(cache, false)
            .ConfigureAwait(false);

        var additionalFormatPaths = WriteAdditionalFormats(parameters, CacheFilename, globalState.DirectoryPath);
        Log.Information(
            "[APS Cache] Wrote {ParameterCount} APS parameters to {JsonPath}. Additional artifacts: {AdditionalFormatPaths}",
            parameters?.Results?.Count ?? 0,
            cacheFilePath,
            additionalFormatPaths
        );

        return new ParametersServiceCacheData(
            parameters?.Results?.Count ?? 0,
            cacheFilePath,
            additionalFormatPaths
        );
    }

    public static async Task<CurrentParametersResolution> ResolveCurrentAsync(string? collectionId = null) {
        var configured = new CacheParametersServiceSettings();
        var provider = new ExplicitParametersServiceSettings(
            configured.GetAccountId(),
            configured.GetGroupId(),
            collectionId ?? configured.GetCollectionId()
        );
        var current = await CreateParametersClient(AcquireParameterServiceAccessToken(), provider)
            .GetParameters(null!, false)
            .ConfigureAwait(false);
        var rows = current.Results?.Where(parameter => !parameter.IsArchived).ToList() ?? [];
#if NET8_0_OR_GREATER
        var canonical = JsonSerializer.Serialize(rows.OrderBy(parameter => parameter.Id, StringComparer.Ordinal).ToList(), Parameters.JsonOptions);
#else
        var canonical = JsonConvert.SerializeObject(rows.OrderBy(parameter => parameter.Id, StringComparer.Ordinal).ToList());
#endif
        using var sha = SHA256.Create();
        var digest = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(canonical)))
            .Replace("-", string.Empty)
            .ToLowerInvariant();
        return new CurrentParametersResolution(
            provider.GetCollectionId(),
            digest,
            rows.Select(parameter => parameter.Id).OfType<string>().Where(id => !string.IsNullOrWhiteSpace(id)).ToHashSet(StringComparer.Ordinal),
            rows
        );
    }

    private static Parameters CreateParametersClient(string accessToken, IParametersTokenProvider tokenProvider) {
        var httpClient = new HttpClient {
            BaseAddress = new Uri("https://developer.api.autodesk.com/"),
            DefaultRequestHeaders = {
                Accept = { new MediaTypeWithQualityHeaderValue("application/json") },
                Authorization = new AuthenticationHeaderValue("Bearer", accessToken)
            }
        };

        return new Parameters(httpClient, tokenProvider);
    }

    internal static string AcquireParameterServiceAccessToken() =>
        Pe.Revit.Public.Ui.RevitSsoAuth.TryGetAccessToken(out var token, out var error) && !string.IsNullOrWhiteSpace(token)
            ? token!
            : throw new InvalidOperationException(error ?? "Autodesk SSO access token is unavailable.");

    private static IReadOnlyList<string> WriteAdditionalFormats(
        ParametersApi.Parameters parameters,
        string baseFilename,
        string stateDirectoryPath) {
        if (parameters?.Results == null) return [];

        var basePath = Path.Combine(stateDirectoryPath, baseFilename);

        var enrichedData = parameters.Results
            .Where(p => !p.IsArchived)
            .OrderBy(p => p.Name)
            .Select(p => new EnrichedParameterData(p))
            .ToList();

        if (enrichedData.Count == 0)
            return [];

        var writtenPaths = new List<string> { $"{basePath}.csv", $"{basePath}.md" };

        WriteCsv(enrichedData, writtenPaths[0]);
        WriteMarkdown(enrichedData, writtenPaths[1]);
        return writtenPaths;
    }

    private static void WriteCsv(List<EnrichedParameterData> data, string filePath) {
        if (data.Count == 0) return;

#if NET8_0_OR_GREATER
        var json = JsonSerializer.Serialize(data, Parameters.JsonOptions);
        var jsonArray = JsonNode.Parse(json)?.AsArray() ?? [];

        var properties = jsonArray
            .OfType<JsonObject>()
            .SelectMany(obj => obj.Select(pair => pair.Key))
            .Distinct()
            .ToList();

        var lines = new List<string> { string.Join(",", properties.Select(EscapeCsvField)) };

        foreach (var item in jsonArray.OfType<JsonObject>()) {
            var values = properties.Select(prop => ConvertJsonValueToCsvField(item[prop]));
            lines.Add(string.Join(",", values));
        }
#else
        var json = JsonConvert.SerializeObject(data);
        var jsonArray = JArray.Parse(json);

        var properties = jsonArray
            .OfType<JObject>()
            .SelectMany(obj => obj.Properties().Select(prop => prop.Name))
            .Distinct()
            .ToList();

        var lines = new List<string> { string.Join(",", properties.Select(EscapeCsvField)) };

        foreach (var item in jsonArray.OfType<JObject>()) {
            var values = properties.Select(prop => ConvertJsonValueToCsvField(item[prop]));
            lines.Add(string.Join(",", values));
        }
#endif

        File.WriteAllText(filePath, string.Join(Environment.NewLine, lines));
    }

    private static void WriteMarkdown(List<EnrichedParameterData> data, string filePath) {
        if (data.Count == 0) return;

        var sb = new StringBuilder();

        _ = sb.AppendLine("---");
        _ = sb.AppendLine($"Total Parameters: {data.Count}");
        _ = sb.AppendLine($"Generated: {DateTime.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ}");

        var sections = GetSectionRanges(data);
        if (sections.Count != 0) {
            _ = sb.AppendLine();
            _ = sb.AppendLine("Sections:");
            foreach (var section in sections.OrderBy(kvp => kvp.Value.start)) {
                var prefix = section.Key;
                var start = section.Value.start;
                var end = section.Value.end;
                var count = end - start + 1;
                _ = sb.AppendLine($"- `{prefix}*`: #{start}-{end} ({count} params)");
            }
        }

        _ = sb.AppendLine("---");
        _ = sb.AppendLine("# Human Readable Parameters Service Cache Summary");
        _ = sb.AppendLine();

        for (var i = 0; i < data.Count; i++) {
            var param = data[i];
            _ = sb.AppendLine($"## {i + 1}. ({(param.IsInstance ? "INST" : "TYPE")}) **{param.Name}**");
            _ = sb.AppendLine(
                $"- Description: {(string.IsNullOrWhiteSpace(param.Description) ? "No description provided" : param.Description)}");
            _ = sb.AppendLine($"- Spec: {param.SpecLabel} (`{param.SpecId}`)");

            if (param.ReadOnly)
                _ = sb.AppendLine("Read-Only: Yes");

            _ = sb.AppendLine();
        }

        File.WriteAllText(filePath, sb.ToString());
    }

#if NET8_0_OR_GREATER
    private static string ConvertJsonValueToCsvField(JsonNode? token) {
        if (token == null) return string.Empty;

        if (token is JsonArray array) {
            var items = array.Select(t => t?.ToString() ?? string.Empty).OrderBy(s => s);
            return EscapeCsvField(string.Join("; ", items));
        }

        return EscapeCsvField(token.ToString());
    }
#else
    private static string ConvertJsonValueToCsvField(JToken? token) {
        if (token == null || token.Type == JTokenType.Null) return string.Empty;

        if (token is JArray array) {
            var items = array.Select(t => t?.ToString() ?? string.Empty).OrderBy(s => s);
            return EscapeCsvField(string.Join("; ", items));
        }

        return EscapeCsvField(token.ToString());
    }
#endif

    private static string EscapeCsvField(string field) {
        if (string.IsNullOrEmpty(field)) return string.Empty;

        if (field.Contains(',') || field.Contains('"') || field.Contains('\n'))
            return $"\"{field.Replace("\"", "\"\"")}\"";

        return field;
    }

    private static Dictionary<string, (int start, int end)> GetSectionRanges(List<EnrichedParameterData> data) {
        const int SectionQuantityThreshold = 4;
        const int MinConsecutiveCount = 3;
        var prefixLength = 1;
        Dictionary<string, (int start, int end)> sections = [];

        while (sections.Count < SectionQuantityThreshold && prefixLength <= 10) {
            sections = IdentifySections(data, prefixLength, MinConsecutiveCount);
            prefixLength++;
        }

        return sections;
    }

    private static Dictionary<string, (int start, int end)> IdentifySections(
        List<EnrichedParameterData> data,
        int prefixLength,
        int minConsecutiveCount) {
        var sections = new Dictionary<string, (int start, int end)>();

        if (data.Count == 0) return sections;

        var currentPrefix = GetPrefix(data[0].Name, prefixLength);
        var sectionStart = 0;

        for (var i = 1; i < data.Count; i++) {
            var prefix = GetPrefix(data[i].Name, prefixLength);

            if (prefix != currentPrefix) {
                var sectionLength = i - sectionStart;
                if (sectionLength >= minConsecutiveCount && !string.IsNullOrEmpty(currentPrefix))
                    sections[currentPrefix] = (sectionStart + 1, i);

                currentPrefix = prefix;
                sectionStart = i;
            }
        }

        var lastSectionLength = data.Count - sectionStart;
        if (lastSectionLength >= minConsecutiveCount && !string.IsNullOrEmpty(currentPrefix))
            sections[currentPrefix] = (sectionStart + 1, data.Count);

        return sections;
    }

    private static string GetPrefix(string? name, int length) {
        if (string.IsNullOrEmpty(name)) return string.Empty;
        return length > name.Length ? name : name.Substring(0, length);
    }
}

public sealed record CurrentParametersResolution(
    string CollectionId,
    string Digest,
    IReadOnlyCollection<string> ResourceIds,
    IReadOnlyList<ParametersApi.Parameters.ParametersResult> Definitions
);

internal sealed record ExplicitParametersServiceSettings(string AccountId, string GroupId, string CollectionId) : IParametersTokenProvider {
    public string GetAccountId() => this.AccountId;
    public string GetGroupId() => this.GroupId;
    public string GetCollectionId() => this.CollectionId;
}

public static class ApsAuthActions {
    public static string RevitSignInStatusDetail() {
        _ = ParametersServiceCache.AcquireParameterServiceAccessToken();
        return "Autodesk sign-in is available in Revit.";
    }
}

public sealed class EnrichedParameterData {
    public EnrichedParameterData(ParametersApi.Parameters.ParametersResult param) {
        this.Id = param.Id;
        this.Name = param.Name;
        this.Description = param.Description;
        this.SpecId = param.SpecId;
        this.SpecLabel = new ForgeTypeId(param.SpecId).ToLabel();
        this.ValueTypeId = param.ValueTypeId;
        this.ReadOnly = param.ReadOnly;
        this.CreatedBy = param.CreatedBy;
        this.CreatedAt = param.CreatedAt;
        this.IsArchived = param.IsArchived;

        if (param.Metadata == null) return;

        this.IsInstance = param.DownloadOptions.IsInstance;
        this.Visible = param.DownloadOptions.Visible;

        this.GroupId = TryGetMetadataBindingId(param.Metadata, "group");
        this.GroupLabel = TryGetForgeLabel(this.GroupId, param.Name, "group");

        this.CategoryIds = GetMetadataBindingIds(param.Metadata, "categories");
        this.CategoryLabels = this.CategoryIds
            .Select(categoryId => TryGetForgeLabel(categoryId, param.Name, "category"))
            .Where(label => !string.IsNullOrWhiteSpace(label))
            .ToList();
    }

    public string? Id { get; }
    public string? Name { get; }
    public string? Description { get; }
    public string? SpecId { get; }
    public string SpecLabel { get; } = string.Empty;
    public string? ValueTypeId { get; }
    public bool ReadOnly { get; }
    public string? CreatedBy { get; }
    public string? CreatedAt { get; }
    public bool IsArchived { get; }
    public bool IsInstance { get; }
    public bool Visible { get; }
    public string? GroupId { get; }
    public string GroupLabel { get; } = string.Empty;
    public List<string> CategoryIds { get; } = [];
    public List<string> CategoryLabels { get; } = [];

    private static string? TryGetMetadataBindingId(
        IEnumerable<ParametersApi.Parameters.ParametersResult.RawMetadataValue> metadata,
        string metadataId) =>
        metadata.FirstOrDefault(m => m.Id == metadataId)?.Value switch {
            ParametersApi.Parameters.ParametersResult.ParameterDownloadOpts.MetadataBinding binding => binding.Id,
#if NET8_0_OR_GREATER
            JsonElement { ValueKind: JsonValueKind.Object } el =>
                el.TryGetProperty("id", out var idProp) ? idProp.GetString()
                : el.TryGetProperty("Id", out var upperId) ? upperId.GetString()
                : null,
#else
            JObject obj => obj.GetValue("id", StringComparison.OrdinalIgnoreCase)?.Value<string>(),
#endif
            _ => null
        };

    private static List<string> GetMetadataBindingIds(
        IEnumerable<ParametersApi.Parameters.ParametersResult.RawMetadataValue> metadata,
        string metadataId) =>
        metadata.FirstOrDefault(m => m.Id == metadataId)?.Value switch {
            List<ParametersApi.Parameters.ParametersResult.ParameterDownloadOpts.MetadataBinding> bindings =>
                bindings.Select(binding => binding.Id).Where(id => !string.IsNullOrWhiteSpace(id)).ToList()!,
#if NET8_0_OR_GREATER
            JsonElement { ValueKind: JsonValueKind.Array } el => el
                .EnumerateArray()
                .Where(item => item.ValueKind == JsonValueKind.Object)
                .Select(item =>
                    item.TryGetProperty("id", out var idProp) ? idProp.GetString()
                    : item.TryGetProperty("Id", out var upperId) ? upperId.GetString()
                    : null)
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Cast<string>()
                .ToList(),
#else
            JArray arr => arr
                .OfType<JObject>()
                .Select(item => item.GetValue("id", StringComparison.OrdinalIgnoreCase)?.Value<string>())
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Cast<string>()
                .ToList(),
#endif
            _ => []
        };

    private static string TryGetForgeLabel(string? forgeTypeId, string? parameterName, string metadataKind) {
        if (string.IsNullOrWhiteSpace(forgeTypeId))
            return string.Empty;

        try {
            return new ForgeTypeId(forgeTypeId).ToReadableLabel();
        } catch (Exception ex) {
            Log.Debug(
                ex,
                "[APS Cache] Failed to derive {MetadataKind} label for parameter {ParameterName}. ForgeTypeId={ForgeTypeId}",
                metadataKind,
                parameterName,
                forgeTypeId);
            return string.Empty;
        }
    }
}

public sealed class CacheParametersServiceSettings : IParametersTokenProvider {
    public string GetAccountId() => ProductPreferences.FirmId(p => p.Bim360AccountId, nameof(ProductPreferences.Bim360AccountId));
    public string GetGroupId() => ProductPreferences.FirmId(p => p.ParamServiceGroupId, nameof(ProductPreferences.ParamServiceGroupId));
    public string GetCollectionId() =>
        ProductPreferences.FirmId(p => p.ParamServiceCollectionId, nameof(ProductPreferences.ParamServiceCollectionId));
}
