using System.ComponentModel;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData;

[Description("One Autodesk hub: an ACC or BIM 360 account, or a personal hub.")]
public sealed record AutodeskHub(
    [property: Description("Pass as hubId. An ACC or BIM 360 account is 'b.' followed by the account id.")]
    string HubId,
    string Name,
    [property: Description("US, EMEA or another Autodesk region.")]
    string? Region,
    [property: Description("account for ACC and BIM 360, personal for a personal hub, team for a Fusion team hub.")]
    string Kind);

public sealed record AutodeskHubsData(List<AutodeskHub> Hubs);

public sealed record AutodeskProjectsRequest(
    [property: Description("A hubId from autodesk.hubs.")]
    string HubId,
    [property: Description("Keep only projects whose name contains this text, in any case. Omit for every project.")]
    string? Name = null,
    [property: Description("Most projects to answer. Default 200.")]
    int? Max = null);

[Description("One ACC or BIM 360 project.")]
public sealed record AutodeskProject(
    [property: Description("Pass as projectId. 'b.' followed by the project id that ACC's own APIs take bare.")]
    string ProjectId,
    string Name,
    [property: Description("ACC or BIM360, as Autodesk reports it.")]
    string? Kind);

public sealed record AutodeskProjectsData(
    string HubId,
    List<AutodeskProject> Projects,
    [property: Description("True when the hub holds more projects than were answered. Narrow with name, or raise max.")]
    bool More);

public sealed record AutodeskFolderRequest(
    [property: Description("A projectId from autodesk.projects.")]
    string ProjectId,
    [property: Description("A folder id from an earlier answer. Omit for the project's top folders.")]
    string? FolderId = null,
    [property: Description("Most entries to answer. Default 200.")]
    int? Max = null);

[Description("The three ids instances.open takes as cloudVersion to open that saved version as a disposable copy.")]
public sealed record AutodeskCloudVersion(string ProjectId, string ItemId, string VersionId);

[Description("One saved version of a file.")]
public sealed record AutodeskVersion(
    [property: Description("Pass whole as cloudVersion to instances.open, or its projectId and versionId to autodesk.download.")]
    AutodeskCloudVersion CloudVersion,
    int VersionNumber,
    DateTimeOffset? SavedAtUtc,
    [property: Description("The Autodesk user who saved it, as Autodesk reports the name.")]
    string? SavedBy,
    string? Name,
    [property: Description("rvt, pdf, dwg and so on.")]
    string? FileType,
    long? Bytes);

[Description("A folder or a file inside a folder.")]
public sealed record AutodeskEntry(
    [property: Description("folder or file.")]
    string Kind,
    [property: Description("For a folder, pass as folderId to autodesk.folder. For a file, pass as itemId to autodesk.versions.")]
    string Id,
    string Name,
    [property: Description("A file's newest version. Null for a folder.")]
    AutodeskVersion? Latest);

public sealed record AutodeskFolderData(
    string ProjectId,
    [property: Description("Null when these are the project's top folders.")]
    string? FolderId,
    List<AutodeskEntry> Entries,
    [property: Description("True when the folder holds more than was answered. Raise max.")]
    bool More);

public sealed record AutodeskVersionsRequest(
    [property: Description("A cloud model's cld:// address, from a document row or a recent or cloud mention. Give this, or projectId and itemId.")]
    string? Source = null,
    string? ProjectId = null,
    [property: Description("A file's id from autodesk.folder.")]
    string? ItemId = null,
    [property: Description("Most versions to answer, newest first. Default 50.")]
    int? Max = null);

public sealed record AutodeskVersionsData(
    string ProjectId,
    string ItemId,
    string? Name,
    [property: Description("A cloud Revit model's cld:// address: instances.open takes it as source, together with a row's cloudVersion. Null for any other file.")]
    string? Source,
    [property: Description("Newest first.")]
    List<AutodeskVersion> Versions,
    [property: Description("True when older versions exist than were answered. Raise max.")]
    bool More);

public sealed record AutodeskDownloadRequest(
    string ProjectId,
    [property: Description("A versionId from autodesk.versions or autodesk.folder.")]
    string VersionId,
    [property: Description("Full path of the file to write, or of a folder to save it in under its Autodesk name.")]
    string Path,
    [property: Description("Replace a file already at path. Default false.")]
    bool? Overwrite = null);

public sealed record AutodeskDownloadData(
    string Path,
    long Bytes,
    string Sha256,
    string VersionId,
    string? ItemId);

public sealed record AutodeskGetRequest(
    [property: Description("An Autodesk API path with its query, relative to https://developer.api.autodesk.com/, or a full next-page link an earlier answer gave on that host. For example construction/issues/v1/projects/<project id without b.>/issues?limit=50.")]
    string Path);

public sealed record AutodeskGetData(
    string Path,
    [property: Description("Autodesk's answer, unchanged.")]
    JToken Body);
