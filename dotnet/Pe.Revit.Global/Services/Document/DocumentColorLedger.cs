using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.StorageRuntime;
using Pe.Shared.StorageRuntime.Json;
using Serilog;
#if NET8_0_OR_GREATER
using System.Text.Json;
using System.Text.Json.Serialization;
#else
using Newtonsoft.Json;
#endif
using System.Windows.Media;
using WpfColor = System.Windows.Media.Color;

namespace Pe.Revit.Global.Services.Document;

#if NET8_0_OR_GREATER
[JsonSourceGenerationOptions(PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(DocumentColorLedgerData))]
internal sealed partial class DocumentColorLedgerJsonContext : JsonSerializerContext;
#endif

public static class DocumentColorLedger {
    private static readonly (string Slot, WpfColor Color)[] Palette = [
        ("blue", Pastel(0x00, 0x56, 0x95)),
        ("green", Pastel(0x2F, 0x6A, 0x4A)),
        ("slate", Pastel(0x4F, 0x64, 0x73)),
        ("lichen", Pastel(0x6C, 0x7A, 0x4F)),
        ("clay", Pastel(0x8A, 0x5E, 0x3B)),
        ("kiln", Pastel(0x84, 0x7A, 0x67))
    ];

    private static WpfColor Pastel(byte r, byte g, byte b) {
        const double towardWhite = 0.4;
        return WpfColor.FromRgb(Lift(r), Lift(g), Lift(b));

        static byte Lift(byte channel) => (byte)(channel + ((255 - channel) * towardWhite));
    }

    private static readonly JsonReader<DocumentColorLedgerData> File =
        StorageClient.Default.Global().State().Json<DocumentColorLedgerData>("document-colors", StoredPolicy.Keep, "Document colors");

    private static DocumentColorLedgerData? _data;
    private static bool _kept;

    private static DocumentColorLedgerData Data {
        get {
            if (_data != null) return _data;
            _data = ReadData(File.FilePath);
            _kept = _data == null && System.IO.File.Exists(File.FilePath);
            _data ??= new DocumentColorLedgerData();

            return _data;
        }
    }

    internal static DocumentColorLedgerData? ReadData(string path) =>
        StoredFile.Read(path, StoredPolicy.Keep, "Document colors", text => {
#if NET8_0_OR_GREATER
            var data = JsonSerializer.Deserialize(text, DocumentColorLedgerJsonContext.Default.DocumentColorLedgerData);
#else
            var data = JsonConvert.DeserializeObject<DocumentColorLedgerData>(text);
#endif
            return data is { SchemaVersion: 1, Assignments: not null } ? data
                : throw new InvalidDataException("Invalid document color ledger");
        });

    public static bool TabColoringEnabled {
        get => Data.TabColoringEnabled;
        set {
            Data.TabColoringEnabled = value;
            Save();
        }
    }

    public static bool WholeTabFill {
        get => Data.WholeTabFill;
        set {
            Data.WholeTabFill = value;
            Save();
        }
    }

    public static WpfColor GetColor(Autodesk.Revit.DB.Document? document) {
        if (document == null || !document.IsValidObject) return Colors.Gray;

        var key = document.DocumentSourceKey();
        if (Data.Assignments.TryGetValue(key, out var slot)) {
            foreach (var entry in Palette) {
                if (entry.Slot == slot)
                    return entry.Color;
            }
        }

        var assigned = LeastUsedSlot();
        Data.Assignments[key] = assigned.Slot;
        Save();
        return assigned.Color;
    }

    private static (string Slot, WpfColor Color) LeastUsedSlot() {
        var best = Palette[0];
        var bestCount = int.MaxValue;
        foreach (var entry in Palette) {
            var count = Data.Assignments.Values.Count(s => s == entry.Slot);
            if (count >= bestCount) continue;
            best = entry;
            bestCount = count;
        }

        return best;
    }

    private static void Save() {
        if (_kept) return;
        try {
#if NET8_0_OR_GREATER
            var json = JsonSerializer.Serialize(Data, DocumentColorLedgerJsonContext.Default.DocumentColorLedgerData);
#else
            var json = JsonConvert.SerializeObject(Data);
#endif
            StoredFile.WriteAtomic(File.FilePath, Encoding.UTF8.GetBytes(json), overwrite: true);
        } catch (Exception exception) {
            Log.Warning(exception, "Could not save document colors at {Path}", File.FilePath);
        }
    }
}

public sealed class DocumentColorLedgerData {
    public int SchemaVersion { get; set; } = 1;
    public bool TabColoringEnabled { get; set; } = true;
    public bool WholeTabFill { get; set; }
    public Dictionary<string, string> Assignments { get; set; } = [];
}
