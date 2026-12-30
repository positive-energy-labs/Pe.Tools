using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace Pe.Revit.Global.Services.Aps;

public sealed class AutodeskCloud : IDisposable {
    public static readonly Uri Origin = new("https://developer.api.autodesk.com/");
    private const int PageSize = 200;
    private const string SignInDoor = "Ask the person to sign in at the top right of the Revit window, then send this again. Pe borrows that Revit's sign-in and holds none of its own.";
    private static readonly ConcurrentDictionary<string, string> ProjectOfGuid = new(StringComparer.OrdinalIgnoreCase);
    private static readonly Regex CloudAddress = new(@"^cld://[^/]+/\{(?<project>[0-9a-fA-F-]{36})\}[^/]*/\{(?<model>[0-9a-fA-F-]{36})\}", RegexOptions.Compiled);

    private readonly HttpClient _http;
    private readonly HttpClient _plain;

    public AutodeskCloud(string token, HttpMessageHandler? handler = null) {
        this._http = handler is null ? new HttpClient() : new HttpClient(handler, false);
        this._http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        this._plain = handler is null ? new HttpClient() : new HttpClient(handler, false);
    }

    public static AutodeskCloud SignedIn() =>
        PeSdk.Public.Ui.RevitSsoAuth.TryGetAccessToken(out var token, out _) && !string.IsNullOrWhiteSpace(token)
            ? new AutodeskCloud(token!)
            : throw Refused("autodesk.signed-out", "This Revit is not signed in to Autodesk.", SignInDoor);

    public void Dispose() {
        this._http.Dispose();
        this._plain.Dispose();
    }

    public static Uri Address(string path) {
        var trimmed = (path ?? "").Trim();
        if (trimmed.Length != 0 && Uri.TryCreate(Origin, trimmed.TrimStart('/', '\\'), out var address)
            && address.Scheme == Uri.UriSchemeHttps && address.Host == Origin.Host && address.UserInfo.Length == 0)
            return address;
        throw BridgeOperationExceptions.BadRequest($"'{path}' is not an address on {Origin.Host}.",
            [BridgeOperationExceptions.Issue("$.path", "autodesk.other-host", $"The sign-in is sent to {Origin.Host} only.",
                "Pass a path such as project/v1/hubs, or a next-page link from an earlier answer. For any other site use pea browser.")]);
    }

    public async Task<JToken> Get(string path, CancellationToken cancellation) {
        var address = Address(path);
        using var answer = await this._http.GetAsync(address, cancellation).ConfigureAwait(false);
        var text = await answer.Content.ReadAsStringAsync().ConfigureAwait(false);
        if (!answer.IsSuccessStatusCode) throw Refusal(answer, address, text);
        try {
            return text.Length == 0 ? JValue.CreateNull() : JToken.Parse(text);
        } catch (JsonException) {
            throw Refused("autodesk.not-json", $"Autodesk answered {address.AbsolutePath} with something that is not JSON.",
                "Download a file with autodesk.download; this read is for API answers.");
        }
    }

    public async Task<AutodeskHubsData> Hubs(CancellationToken cancellation) {
        var (rows, _) = await this.Rows("project/v1/hubs", int.MaxValue, cancellation).ConfigureAwait(false);
        return new AutodeskHubsData([.. rows.Select(hub => new AutodeskHub(
            Text(hub, "id")!,
            Text(hub, "attributes.name") ?? Text(hub, "id")!,
            Text(hub, "attributes.region"),
            (Text(hub, "attributes.extension.type") ?? "") switch {
                var type when type.Contains("bim360") => "account",
                var type when type.Contains("PersonalHub") => "personal",
                _ => "team"
            }))]);
    }

    public async Task<AutodeskProjectsData> Projects(AutodeskProjectsRequest request, CancellationToken cancellation) {
        var max = Limit(request.Max, 200);
        var wanted = request.Name?.Trim();
        var path = $"project/v1/hubs/{Id(request.HubId, "hubId", "autodesk.hubs")}/projects?page[limit]={PageSize}";
        var (rows, more) = await this.Rows(path, max, cancellation,
            row => string.IsNullOrEmpty(wanted) || (Text(row, "attributes.name") ?? "").IndexOf(wanted, StringComparison.OrdinalIgnoreCase) >= 0).ConfigureAwait(false);
        return new AutodeskProjectsData(request.HubId, [.. rows.Select(project => new AutodeskProject(
            Text(project, "id")!, Text(project, "attributes.name") ?? Text(project, "id")!, Text(project, "attributes.extension.data.projectType")))], more);
    }

    public async Task<AutodeskFolderData> Folder(AutodeskFolderRequest request, CancellationToken cancellation) {
        var project = Id(request.ProjectId, "projectId", "autodesk.projects");
        var max = Limit(request.Max, 200);
        if (string.IsNullOrWhiteSpace(request.FolderId)) {
            var (_, tops) = await this.TopFolders(request.ProjectId, cancellation).ConfigureAwait(false);
            return new AutodeskFolderData(request.ProjectId, null, [.. tops.Take(max).Select(folder => Entry(request.ProjectId, folder, null))], tops.Count > max);
        }

        var included = new Dictionary<string, JToken>(StringComparer.Ordinal);
        var path = $"data/v1/projects/{project}/folders/{Uri.EscapeDataString(request.FolderId!.Trim())}/contents?page[limit]={PageSize}";
        var (rows, more) = await this.Rows(path, max, cancellation, null, included).ConfigureAwait(false);
        return new AutodeskFolderData(request.ProjectId, request.FolderId, [.. rows.Select(row =>
            Entry(request.ProjectId, row, Text(row, "relationships.tip.data.id") is { } tip && included.TryGetValue(tip, out var version) ? version : null))], more);
    }

    public async Task<AutodeskVersionsData> Versions(AutodeskVersionsRequest request, CancellationToken cancellation) {
        var max = Limit(request.Max, 50);
        var (projectId, itemId) = string.IsNullOrWhiteSpace(request.Source)
            ? (request.ProjectId, request.ItemId)
            : await this.ItemOf(request.Source!, cancellation).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(projectId) || string.IsNullOrWhiteSpace(itemId))
            throw BridgeOperationExceptions.BadRequest("Name the file: pass source, or projectId and itemId.",
                [BridgeOperationExceptions.Issue("$", "autodesk.no-file", "Neither a cld:// source nor a projectId with an itemId was given.",
                    "A cloud model's cld:// address is on its document row and its recent or cloud mention. For any other file take projectId from autodesk.projects and itemId from autodesk.folder.")]);
        var path = $"data/v1/projects/{Id(projectId!, "projectId", "autodesk.projects")}/items/{Uri.EscapeDataString(itemId!.Trim())}/versions?page[limit]={Math.Min(max, PageSize)}";
        var (rows, more) = await this.Rows(path, max, cancellation).ConfigureAwait(false);
        var versions = rows.Select(row => Version(projectId!, itemId!, row)).OrderByDescending(version => version.VersionNumber).ToList();
        var name = versions.FirstOrDefault()?.Name;
        var source = request.Source?.Trim();
        var cloud = rows.FirstOrDefault(row => Text(row, "attributes.extension.data.modelGuid") is not null);
        if (cloud is not null && Text(cloud, "attributes.extension.data.projectGuid") is { } guid) {
            ProjectOfGuid[guid] = projectId!.Trim();
            if (string.IsNullOrEmpty(source)) {
                var (hub, _) = await this.TopFolders(projectId!, cancellation).ConfigureAwait(false);
                var file = name ?? "model";
                source = $"cld://{hub.Region ?? "US"}/{{{guid}}}p/{{{Text(cloud, "attributes.extension.data.modelGuid")}}}{Uri.EscapeDataString(file.EndsWith(".rvt", StringComparison.OrdinalIgnoreCase) ? file : file + ".rvt")}";
            }
        }
        return new AutodeskVersionsData(projectId!, itemId!, name, string.IsNullOrEmpty(source) ? null : source, versions, more);
    }

    public async Task<AutodeskDownloadData> Download(AutodeskDownloadRequest request, CancellationToken cancellation) {
        var asked = (request.Path ?? "").Trim().Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar);
        if (asked.Length == 0 || !Path.IsPathRooted(asked) || !string.Equals(Path.GetPathRoot(asked), Path.GetPathRoot(Path.GetFullPath(asked)), StringComparison.OrdinalIgnoreCase))
            throw BridgeOperationExceptions.BadRequest("path must be a full path.",
                [BridgeOperationExceptions.Issue("$.path", "autodesk.path", $"'{request.Path}' does not start at a drive or a share.", "Pass the full path of the file to write, or of the folder to save it in under its own name.")]);

        var version = await this.Get($"data/v1/projects/{Id(request.ProjectId, "projectId", "autodesk.projects")}/versions/{Id(request.VersionId, "versionId", "autodesk.versions or autodesk.folder")}", cancellation).ConfigureAwait(false);
        var folder = Directory.Exists(asked) || asked.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal);
        var named = Text(version, "data.attributes.displayName") ?? Text(version, "data.attributes.name") ?? "download";
        var target = Path.GetFullPath(folder ? Path.Combine(asked, string.Concat(named.Select(letter => Path.GetInvalidFileNameChars().Contains(letter) ? '_' : letter))) : asked);
        BridgeOperationException Exists() => Refused("autodesk.file-exists", $"A file is already at {target}.", "Choose another path, or pass overwrite true to replace it.");
        if (File.Exists(target) && request.Overwrite != true) throw Exists();

        var storage = Text(version, "data.relationships.storage.data.id");
        var stored = Regex.Match(storage ?? "", @"^urn:adsk\.objects:os\.object:(?<bucket>[^/]+)/(?<key>.+)$");
        if (!stored.Success && (Text(version, "data.attributes.extension.data.processState") ?? "").StartsWith("PROCESSING", StringComparison.OrdinalIgnoreCase))
            throw Refused("autodesk.not-ready", "Autodesk is still processing that version.", "Send this again in a few minutes, or take the version before it.");
        if (!stored.Success)
            throw Refused("autodesk.no-stored-file", "Autodesk holds no file for that version.",
                "A cloud Revit model is opened, not downloaded: use instances.open with its cld:// address, and cloudVersion for an older version.");
        var signed = await this.Get($"oss/v2/buckets/{Uri.EscapeDataString(stored.Groups["bucket"].Value)}/objects/{Uri.EscapeDataString(stored.Groups["key"].Value)}/signeds3download", cancellation).ConfigureAwait(false);
        if (Text(signed, "url") is not { Length: > 0 } link)
            throw Refused("autodesk.not-ready", $"Autodesk gave no download address for that file (status {Text(signed, "status") ?? "unknown"}).",
                "Send this once more. If it says the same, download the file in ACC through pea browser.");

        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var staged = Path.Combine(Path.GetDirectoryName(target)!, $".{Path.GetFileName(target)}.{Guid.NewGuid():N}.part");
        try {
            long bytes = 0;
            string sha256;
            using (var answer = await this._plain.GetAsync(link, HttpCompletionOption.ResponseHeadersRead, cancellation).ConfigureAwait(false)) {
                if (!answer.IsSuccessStatusCode)
                    throw Refused("autodesk.download-failed", $"The file's storage answered HTTP {(int)answer.StatusCode}.", "Send this again; the download link is new each time.");
                using var from = await answer.Content.ReadAsStreamAsync().ConfigureAwait(false);
                using var to = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                var buffer = new byte[81920];
                int read;
                while ((read = await from.ReadAsync(buffer, 0, buffer.Length, cancellation).ConfigureAwait(false)) > 0) {
                    await to.WriteAsync(buffer, 0, read, cancellation).ConfigureAwait(false);
                    hash.AppendData(buffer, 0, read);
                    bytes += read;
                }
                sha256 = BitConverter.ToString(hash.GetHashAndReset()).Replace("-", "").ToLowerInvariant();
            }
            if (request.Overwrite == true && File.Exists(target)) File.Replace(staged, target, null);
            else
                try {
                    File.Move(staged, target);
                } catch (IOException) when (File.Exists(target)) {
                    throw Exists();
                }
            return new AutodeskDownloadData(target, bytes, sha256, request.VersionId, Text(version, "data.relationships.item.data.id"));
        } finally {
            if (File.Exists(staged)) File.Delete(staged);
        }
    }

    private async Task<(string ProjectId, string ItemId)> ItemOf(string source, CancellationToken cancellation) {
        var address = CloudAddress.Match(source.Trim());
        if (!address.Success)
            throw BridgeOperationExceptions.BadRequest("source is not a cloud model address.",
                [BridgeOperationExceptions.Issue("$.source", "autodesk.source", $"'{source}' does not look like cld://<region>/{{project}}.../{{model}}....",
                    "Copy the cld:// address from the cloud model's document row or mention, or pass projectId and itemId.")]);
        var guid = address.Groups["project"].Value;
        var model = address.Groups["model"].Value;
        var hubs = (await this.Hubs(cancellation).ConfigureAwait(false)).Hubs;
        var listed = (await Task.WhenAll(hubs.Select(hub => this.Projects(new AutodeskProjectsRequest(hub.HubId, null, int.MaxValue), cancellation))).ConfigureAwait(false))
            .SelectMany(hub => hub.Projects.Select(project => (hub.HubId, project.ProjectId)));
        var likely = ProjectOfGuid.TryGetValue(guid, out var known) ? known : "b." + guid;
        var projects = new Queue<(string HubId, string ProjectId)>(listed.OrderByDescending(project => string.Equals(project.ProjectId, likely, StringComparison.OrdinalIgnoreCase)));
        for (var together = 1; projects.Count != 0; together = 6) {
            var batch = Enumerable.Range(0, Math.Min(together, projects.Count)).Select(_ => projects.Dequeue()).ToList();
            var items = await Task.WhenAll(batch.Select(project => this.ModelIn(project.HubId, project.ProjectId, model, cancellation))).ConfigureAwait(false);
            for (var at = 0; at < items.Length; at++)
                if (items[at] is { } itemId) {
                    ProjectOfGuid[guid] = batch[at].ProjectId;
                    return (batch[at].ProjectId, itemId);
                }
        }
        throw Refused("autodesk.model-not-found", "That cloud model is in no project this sign-in can list.",
            "The person signed in to Revit may be a different Autodesk account, or lack access to the model's folder in ACC. List what this sign-in reaches with autodesk.hubs, autodesk.projects and autodesk.folder.");
    }

    private async Task<string?> ModelIn(string hubId, string projectId, string model, CancellationToken cancellation) {
        try {
            var tops = await this.Rows($"project/v1/hubs/{Uri.EscapeDataString(hubId)}/projects/{Uri.EscapeDataString(projectId)}/topFolders", int.MaxValue, cancellation).ConfigureAwait(false);
            foreach (var top in tops.Rows) {
                var path = $"data/v1/projects/{Uri.EscapeDataString(projectId)}/folders/{Uri.EscapeDataString(Text(top, "id")!)}/search?filter[fileType]=rvt&page[limit]={PageSize}";
                var (found, _) = await this.Rows(path, 1, cancellation,
                    row => string.Equals(Text(row, "attributes.extension.data.modelGuid"), model, StringComparison.OrdinalIgnoreCase)).ConfigureAwait(false);
                if (found.Count != 0 && Text(found[0], "relationships.item.data.id") is { } itemId) return itemId;
            }
        } catch (BridgeOperationException refused) when (refused.Issues.Any(issue => issue.Code is "autodesk.not-found" or "autodesk.no-access")) {
        }
        return null;
    }

    private async Task<(AutodeskHub Hub, List<JToken> Folders)> TopFolders(string projectId, CancellationToken cancellation) {
        var hubs = await this.Hubs(cancellation).ConfigureAwait(false);
        BridgeOperationException? last = null;
        foreach (var hub in hubs.Hubs) {
            try {
                var path = $"project/v1/hubs/{Uri.EscapeDataString(hub.HubId)}/projects/{Id(projectId, "projectId", "autodesk.projects")}/topFolders";
                return (hub, (await this.Rows(path, int.MaxValue, cancellation).ConfigureAwait(false)).Rows);
            } catch (BridgeOperationException refused) when (refused.Issues.Any(issue => issue.Code is "autodesk.not-found" or "autodesk.no-access")) {
                if (last?.Issues.Any(issue => issue.Code == "autodesk.no-access") != true) last = refused;
            }
        }
        throw last ?? Refused("autodesk.no-hubs", "This Autodesk sign-in sees no hubs.", "Ask the person which Autodesk account holds the project; the Revit sign-in may be a different account.");
    }

    private async Task<(List<JToken> Rows, bool More)> Rows(string path, int max, CancellationToken cancellation,
        Func<JToken, bool>? keep = null, Dictionary<string, JToken>? included = null) {
        var rows = new List<JToken>();
        string? next = path;
        for (var page = 0; next is not null && page < 25; page++) {
            var answer = await this.Get(next, cancellation).ConfigureAwait(false);
            foreach (var side in answer["included"] as JArray ?? [])
                if (included is not null && Text(side, "id") is { } id) included[id] = side;
            foreach (var row in answer["data"] as JArray ?? []) {
                if (keep is not null && !keep(row)) continue;
                if (rows.Count >= max) return (rows, true);
                rows.Add(row);
            }
            next = Text(answer, "links.next.href");
        }
        return (rows, next is not null);
    }

    private static AutodeskEntry Entry(string projectId, JToken row, JToken? tip) {
        var id = Text(row, "id")!;
        var name = Text(row, "attributes.displayName") ?? Text(row, "attributes.name") ?? id;
        return Text(row, "type") == "folders"
            ? new AutodeskEntry("folder", id, name, null)
            : new AutodeskEntry("file", id, name, tip is null ? null : Version(projectId, id, tip));
    }

    private static AutodeskVersion Version(string projectId, string itemId, JToken row) => new(
        new AutodeskCloudVersion(projectId, itemId, Text(row, "id")!),
        row.SelectToken("attributes.versionNumber")?.Value<int?>() ?? 0,
        Time(row, "attributes.lastModifiedTime") ?? Time(row, "attributes.createTime"),
        Text(row, "attributes.lastModifiedUserName") ?? Text(row, "attributes.createUserName"),
        Text(row, "attributes.displayName") ?? Text(row, "attributes.name"),
        Text(row, "attributes.fileType"),
        row.SelectToken("attributes.storageSize")?.Value<long?>());

    private static DateTimeOffset? Time(JToken row, string path) =>
        DateTimeOffset.TryParse(Text(row, path), System.Globalization.CultureInfo.InvariantCulture,
            System.Globalization.DateTimeStyles.AssumeUniversal | System.Globalization.DateTimeStyles.AdjustToUniversal, out var time) ? time : null;

    private static string? Text(JToken? row, string path) =>
        row?.SelectToken(path) is JValue { Type: not JTokenType.Null } value ? value.ToString(System.Globalization.CultureInfo.InvariantCulture) : null;

    private static int Limit(int? asked, int usual) => asked is > 0 ? asked.Value : usual;

    private static string Id(string value, string name, string from) =>
        !string.IsNullOrWhiteSpace(value)
            ? Uri.EscapeDataString(value.Trim())
            : throw BridgeOperationExceptions.BadRequest($"{name} is required.",
                [BridgeOperationExceptions.Issue($"$.{name}", "autodesk.missing-id", $"{name} is empty.", $"Take it from {from}.")]);

    private static BridgeOperationException Refusal(HttpResponseMessage answer, Uri address, string text) {
        var said = Said(text);
        var where = address.AbsolutePath;
        return answer.StatusCode switch {
            HttpStatusCode.Unauthorized => Refused("autodesk.sign-in-rejected", $"Autodesk did not accept this Revit's sign-in{said}.",
                "It has expired or was signed out elsewhere. Ask the person to sign out and in again at the top right of the Revit window, then send this again."),
            HttpStatusCode.Forbidden => Refused("autodesk.no-access", $"Autodesk refused {where}{said}.",
                "Either this person has no access there, or that Autodesk service does not accept Revit's sign-in. Check the ids with autodesk.hubs, autodesk.projects and autodesk.folder; for a service that refuses this sign-in, read it in ACC through pea browser, where the person is signed in."),
            HttpStatusCode.NotFound => Refused("autodesk.not-found", $"Autodesk has nothing at {where}{said}.",
                "Pass ids exactly as an earlier answer gave them: list with autodesk.hubs, autodesk.projects and autodesk.folder. ACC's own APIs take the project id without its 'b.' prefix."),
            (HttpStatusCode)429 => Refused("autodesk.rate-limited", "Autodesk is limiting requests from this sign-in.",
                $"Wait {(answer.Headers.RetryAfter?.Delta is { } wait ? $"{(int)wait.TotalSeconds} seconds" : "a minute")} and send this again."),
            _ => Refused("autodesk.http", $"Autodesk answered {where} with HTTP {(int)answer.StatusCode}{said}.",
                (int)answer.StatusCode >= 500 ? "Autodesk's service failed; send this again in a minute." : "Check the path and its query against Autodesk's API reference.")
        };
    }

    private static string Said(string text) {
        string? detail = null;
        try {
            var body = JToken.Parse(text);
            detail = Text(body, "errors[0].detail") ?? Text(body, "errors[0].title") ?? Text(body, "developerMessage")
                     ?? Text(body, "detail") ?? Text(body, "message") ?? Text(body, "reason") ?? Text(body, "title");
        } catch (JsonException) {
        }
        return string.IsNullOrWhiteSpace(detail) ? "" : $": {(detail!.Length > 300 ? detail.Substring(0, 300) : detail)}";
    }

    private static BridgeOperationException Refused(string code, string message, string next) =>
        BridgeOperationExceptions.Conflict(message, [BridgeOperationExceptions.Issue("$", code, message, next)]);
}
