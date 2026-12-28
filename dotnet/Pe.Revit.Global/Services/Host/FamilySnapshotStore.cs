using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.RevitData.Families;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Security.Cryptography;
using RevitDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

internal static class FamilySnapshotStore {
    private const int SchemaVersion = 2;

    private static bool Disabled =>
        !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PE_DISABLE_FAMILY_SNAPSHOT_STORE"));

    public static void Persist(RevitDocument document) {
        if (Disabled)
            return;

        string? path = null;
        try {
            if (document.IsFamilyDocument)
                return;

            var shadow = DocShadow.For(document);
            var records = shadow.SnapshotFamilies();
            if (records.Count == 0)
                return;

            var baseVersionGuid = RevitDocument.GetDocumentVersion(document).VersionGUID;
            var entries = new JArray();
            var count = 0;
            foreach (var record in records) {
                string versionGuid;
                try {
                    if (document.GetElement(record.FamilyId.ToElementId()) is not Family family)
                        continue;
                    versionGuid = family.VersionGuid.ToString("D");
                } catch {
                    continue;
                }

                entries.Add(new JObject {
                    ["FamilyId"] = record.FamilyId,
                    ["VersionGuid"] = versionGuid,
                    ["Record"] = JToken.Parse(JsonConvert.SerializeObject(record))
                });
                count++;
            }

            var payload = new JObject {
                ["SchemaVersion"] = SchemaVersion,
                ["BaseVersionGuid"] = baseVersionGuid.ToString("D"),
                ["Entries"] = entries
            };
            path = ResolveStorePath(document);
            StoredFile.WriteAtomic(path, Encoding.UTF8.GetBytes(payload.ToString(Formatting.None)), overwrite: true);
            Log.Debug(
                "Family snapshot store persisted: Document={DocumentKey}, Entries={Entries}",
                document.DocumentKeyId(),
                count);
        } catch (Exception ex) {
            Log.Debug(ex, "Family snapshot store persist failed (ignored).");
        }
    }

    public static void WarmStart(RevitDocument document) {
        if (Disabled)
            return;

        string? path = null;
        try {
            if (document.IsFamilyDocument)
                return;

            path = ResolveStorePath(document);
            if (!File.Exists(path))
                return;

            var payload = StoredFile.Read(path, StoredPolicy.Discard, "Family snapshots", text => {
                if (JToken.Parse(text) is not JObject root
                    || root["SchemaVersion"] is not JValue { Type: JTokenType.Integer } schemaVal
                    || schemaVal.Value<int>() != SchemaVersion
                    || root["BaseVersionGuid"] is not JValue { Type: JTokenType.String, Value: string baseGuid }
                    || root["Entries"] is not JArray rawEntries)
                    throw new InvalidDataException("Invalid family snapshot store");
                var parsed = new List<(long FamilyId, string VersionGuid, AuthoredFamilySnapshot Record)>();
                foreach (var node in rawEntries) {
                    if (node is not JObject obj
                        || obj["FamilyId"] is not JValue { Type: JTokenType.Integer } fidVal
                        || obj["VersionGuid"] is not JValue { Type: JTokenType.String, Value: string vg }
                        || obj["Record"] is not { } recNode)
                        continue;
                    var rec = JsonConvert.DeserializeObject<AuthoredFamilySnapshot>(recNode.ToString(Formatting.None));
                    if (rec is not null) parsed.Add((fidVal.Value<long>(), vg, rec));
                }
                return (BaseVersionGuid: baseGuid, Entries: parsed);
            });
            if (payload.BaseVersionGuid == null) return;

            var changedIds = new HashSet<long>();
            using (var difference = document.GetChangedElements(Guid.Parse(payload.BaseVersionGuid))) {
                foreach (var id in difference.GetCreatedElementIds())
                    _ = changedIds.Add(id.Value());
                foreach (var id in difference.GetModifiedElementIds())
                    _ = changedIds.Add(id.Value());
                foreach (var id in difference.GetDeletedElementIds())
                    _ = changedIds.Add(id.Value());
            }

            var shadow = DocShadow.For(document);
            var seeded = 0;
            foreach (var entry in payload.Entries) {
                if (changedIds.Contains(entry.FamilyId))
                    continue;

                if (document.GetElement(entry.FamilyId.ToElementId()) is not Family family)
                    continue;
                if (!string.Equals(family.VersionGuid.ToString("D"), entry.VersionGuid, StringComparison.OrdinalIgnoreCase))
                    continue;

                shadow.Store(entry.Record);
                seeded++;
            }

            Log.Debug(
                "Family snapshot store warm-start: Document={DocumentKey}, Seeded={Seeded} of {Persisted}",
                document.DocumentKeyId(),
                seeded,
                payload.Entries.Count);
        } catch (Exception ex) {
            Log.Debug(ex, "Family snapshot store warm-start failed; discarding store.");
            if (path != null) StoredFile.Refuse(path, StoredPolicy.Discard, "Family snapshots", ex);
        }
    }

    internal static string ResolveStorePath(RevitDocument document) {
        var directory = Path.Combine(StorageClient.Default.Global().State().DirectoryPath, "family-snapshots");
        _ = Directory.CreateDirectory(directory);
        var keyBytes = Encoding.UTF8.GetBytes(document.DocumentSourceKey());
        string hash;
        using (var sha = SHA256.Create())
            hash = Convert.ToBase64String(sha.ComputeHash(keyBytes)).Replace('/', '-').Replace('+', '_').TrimEnd('=');
        return Path.Combine(directory, $"{hash}.json");
    }
}
