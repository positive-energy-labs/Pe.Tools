using Pe.Shared.Product;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.Rhvac;

public static class SnapshotReader {
    public const int MaxSourceBytes = 32 * 1024 * 1024;
    public static string Hash(byte[] bytes) { using var hash = SHA256.Create(); return string.Concat(hash.ComputeHash(bytes).Select(x => x.ToString("x2"))); }
    public static JObject Read(string path) {
        var extension = Path.GetExtension(path).ToLowerInvariant();
        if (extension != ".rh9" && extension != ".rh10" && extension != ".r10") throw new ArgumentException("Expected .rh9, .rh10 or .r10.");
        var info = new FileInfo(path);
        if (info.Length > MaxSourceBytes) throw new ArgumentException("Source exceeds 32 MiB.");
        return ReadBytes(info.Name, File.ReadAllBytes(info.FullName));
    }
    public static JObject ReadBytes(string fileName, byte[] bytes) {
        if (bytes.Length > MaxSourceBytes) throw new ArgumentException("Source exceeds 32 MiB.");
        var extension = Path.GetExtension(fileName).ToLowerInvariant();
        if (extension != ".rh9" && extension != ".rh10" && extension != ".r10") throw new ArgumentException("Expected .rh9, .rh10 or .r10.");
        bytes = (byte[])bytes.Clone();
        var source = new JObject { ["fileName"] = Path.GetFileName(fileName), ["sha256"] = Hash(bytes), ["bytesBase64"] = Convert.ToBase64String(bytes) };
        var temp = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, "pe-rhvac-" + Guid.NewGuid().ToString("N")); Directory.CreateDirectory(temp);
        try {
            using var jet = new JetReader(temp);
            var diagnostics = new JArray(); var embedded = new JArray();
            var raw = ReadReport(jet, fileName, bytes);
            var decoded = DecodeTables(raw, jet, diagnostics, embedded, null, 0);
            foreach (var required in new[] { "Room", "System", "Project" }) if (raw[required] == null) diagnostics.Add(ValueCodec.Diagnostic("missing-table", "Required user table not found: " + required));
            return new JObject { ["schemaVersion"] = 1, ["source"] = source, ["tables"] = decoded, ["rawTables"] = raw, ["embedded"] = embedded, ["diagnostics"] = diagnostics };
        } finally { Directory.Delete(temp, true); }
    }
    private static JObject ReadReport(JetReader jet, string fileName, byte[] bytes) {
        try {
            if (!IsJet(bytes)) throw new InvalidDataException("The file has no Jet database header.");
            return jet.Read(bytes);
        } catch (InvalidDataException e) { throw new InvalidDataException(Path.GetFileName(fileName) + " is not a readable load report.", e); }
    }
    private static bool IsJet(byte[] bytes) => bytes.Length >= 19 && Encoding.ASCII.GetString(bytes, 4, 15) == "Standard Jet DB";
    private static JObject DecodeTables(JObject raw, JetReader jet, JArray diagnostics, JArray embedded, string? parent, int depth, string? rootTable = null, int? rootNumber = null) {
        var decoded = (JObject)raw.DeepClone();
        foreach (var table in decoded.Properties()) {
            var rows = (JArray)table.Value["rows"]!;
            for (var index = 0; index < rows.Count; index++) {
                var row = (JObject)rows[index];
                foreach (var field in row.Properties().ToArray()) {
                    if (field.Value is not JObject binary || binary["binary"]?.Type != JTokenType.String) continue;
                    var bytes = Convert.FromBase64String((string)binary["binary"]!);
                    if (IsJet(bytes)) {
                        var location = parent == null ? field.Name : parent + "/" + table.Name + "/" + index + "/" + field.Name;
                        try {
                            if (depth >= 4) throw new InvalidOperationException("Embedded database recursion exceeds four levels.");
                            var nestedRaw = jet.Read(bytes);
                            var owningTable = rootTable ?? table.Name; var owningNumber = rootNumber ?? (int?)row["Number"] ?? index;
                            var nested = DecodeTables(nestedRaw, jet, diagnostics, embedded, location, depth + 1, owningTable, owningNumber);
                            embedded.Add(new JObject { ["table"] = owningTable, ["recordNumber"] = owningNumber, ["column"] = location, ["tables"] = nested });
                        } catch (Exception e) { var diagnostic = ValueCodec.Diagnostic("unsupported-blob", e.Message); diagnostic["table"] = table.Name; diagnostic["column"] = location; diagnostic["recordNumber"] = row["Number"] ?? new JValue(index); diagnostics.Add(diagnostic); }
                        continue;
                    }
                    var result = ValueCodec.Decode(bytes); field.Value = result.Value;
                    foreach (var item in result.Diagnostics) { item["table"] = table.Name; item["column"] = field.Name; item["recordNumber"] = row["Number"] ?? new JValue(index); diagnostics.Add(item); }
                }
            }
        }
        return decoded;
    }
}
