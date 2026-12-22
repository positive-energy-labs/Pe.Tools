using Newtonsoft.Json;

namespace Pe.Revit.Space;

public static class SliceJson {
    private static readonly JsonSerializer Serializer = JsonSerializer.Create(new JsonSerializerSettings {
        Formatting = Formatting.None,
        FloatParseHandling = FloatParseHandling.Double,
        DateParseHandling = DateParseHandling.DateTime,
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
    });

    public static void Write(SliceAnswer answer, Stream stream) {
        using var w = new StreamWriter(stream, System.Text.Encoding.UTF8, 1 << 16, true);
        using var j = new JsonTextWriter(w) { CloseOutput = false };
        Serializer.Serialize(j, answer);
        j.Flush();
    }

    public static SliceAnswer Read(Stream stream) {
        using var r = new StreamReader(stream, System.Text.Encoding.UTF8, true, 1 << 16, true);
        using var j = new JsonTextReader(r) { CloseInput = false };
        return Serializer.Deserialize<SliceAnswer>(j)
            ?? throw new InvalidDataException("slice json deserialized to null");
    }
}
