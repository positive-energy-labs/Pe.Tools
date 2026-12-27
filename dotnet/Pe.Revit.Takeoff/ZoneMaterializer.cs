using Newtonsoft.Json.Linq;
#if NET8_0_OR_GREATER
using System.Text.Json;
using System.Text.Json.Serialization;
#else
using Newtonsoft.Json;
#endif

namespace Pe.Revit.Takeoff;

public sealed record RegionProvenance(
    string? Zone,
    string RunId,
    string SourceRoomId,
    double SourceSqft)
{
    public Pe.Revit.Partition.Room? Partition { get; init; }
    internal string? OriginalTrace { get; init; }
    public RegionMeasurement? Measurement { get; init; }

    public TakeoffRhvacLink? Rhvac { get; init; }

    public string? GeometryHash { get; init; }
    public string? WallHash { get; init; }

    public List<string> Flags { get; init; } = [];

    public List<string>? MergedFrom { get; init; }

    public IDictionary<string, JToken> Unknown { get; init; } = new Dictionary<string, JToken>();

    public string ToJson() => TakeoffJson.Serialize(this);

    public static RegionProvenance Default => new(null, Rooms.RunDrawn, "", 0);

    internal bool OriginalUnavailable => this.OriginalTrace != null && this.Partition == null;

    public static RegionProvenance FromJson(string json)
    {
        RegionProvenance provenance;
        try
        {
            provenance = TakeoffJson.Deserialize<RegionProvenance>(json)
                         ?? throw new InvalidOperationException("provenance blob is empty");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"provenance blob is not valid JSON: {ex.Message}");
        }
        return provenance.Unknown.Keys.Any(key => string.Equals(key, "version", StringComparison.OrdinalIgnoreCase)
                                                  || string.Equals(key, "v", StringComparison.OrdinalIgnoreCase))
            ? throw new InvalidOperationException("provenance data holds a version; the version belongs to the envelope")
            : provenance;
    }
}

#if NET8_0_OR_GREATER
internal sealed class RegionProvenanceJsonConverter : JsonConverter<RegionProvenance>
{
    public override RegionProvenance? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var doc = JsonDocument.ParseValue(ref reader);
        if (doc.RootElement.ValueKind == JsonValueKind.Null) return null;
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
            throw new JsonException("RegionProvenance must be a JSON object.");

        string? zone = null;
        string runId = "";
        string sourceRoomId = "";
        double sourceSqft = 0;
        Pe.Revit.Partition.Room? partition = null;
        string? originalTrace = null;
        RegionMeasurement? measurement = null;
        TakeoffRhvacLink? rhvac = null;
        string? geometryHash = null;
        string? wallHash = null;
        List<string> flags = [];
        List<string>? mergedFrom = null;
        var unknown = new Dictionary<string, JToken>(StringComparer.Ordinal);

        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            switch (prop.Name.ToLowerInvariant())
            {
                case "zone":
                    zone = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.GetString();
                    break;
                case "runid":
                    runId = prop.Value.GetString() ?? "";
                    break;
                case "sourceroomid":
                    sourceRoomId = prop.Value.GetString() ?? "";
                    break;
                case "sourcesqft":
                    sourceSqft = prop.Value.GetDouble();
                    break;
                case "partition":
                    partition = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.Deserialize<Pe.Revit.Partition.Room>(options);
                    break;
                case "originaltrace":
                    originalTrace = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.GetString();
                    break;
                case "measurement":
                    measurement = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.Deserialize<RegionMeasurement>(options);
                    break;
                case "r10":
                case "rhvac":
                    rhvac = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.Deserialize<TakeoffRhvacLink>(options);
                    break;
                case "geometryhash":
                    geometryHash = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.GetString();
                    break;
                case "wallhash":
                    wallHash = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.GetString();
                    break;
                case "flags":
                    flags = prop.Value.ValueKind == JsonValueKind.Null ? [] : prop.Value.Deserialize<List<string>>(options) ?? [];
                    break;
                case "mergedfrom":
                    mergedFrom = prop.Value.ValueKind == JsonValueKind.Null ? null : prop.Value.Deserialize<List<string>>(options);
                    break;
                default:
                    unknown[prop.Name] = JToken.Parse(prop.Value.GetRawText());
                    break;
            }
        }

        return new RegionProvenance(zone, runId, sourceRoomId, sourceSqft)
        {
            Partition = partition,
            OriginalTrace = originalTrace,
            Measurement = measurement,
            Rhvac = rhvac,
            GeometryHash = geometryHash,
            WallHash = wallHash,
            Flags = flags,
            MergedFrom = mergedFrom,
            Unknown = unknown,
        };
    }

    public override void Write(Utf8JsonWriter writer, RegionProvenance value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteString("zone", value.Zone);
        writer.WriteString("runId", value.RunId);
        writer.WriteString("sourceRoomId", value.SourceRoomId);
        writer.WriteNumber("sourceSqft", value.SourceSqft);
        if (value.Partition is not null)
        {
            writer.WritePropertyName("partition");
            JsonSerializer.Serialize(writer, value.Partition, options);
        }
        if (value.OriginalTrace is not null)
            writer.WriteString("originalTrace", value.OriginalTrace);
        writer.WritePropertyName("measurement");
        JsonSerializer.Serialize(writer, value.Measurement, options);
        writer.WritePropertyName("r10");
        JsonSerializer.Serialize(writer, value.Rhvac, options);
        writer.WriteString("geometryHash", value.GeometryHash);
        writer.WriteString("wallHash", value.WallHash);
        writer.WritePropertyName("flags");
        JsonSerializer.Serialize(writer, value.Flags, options);
        if (value.MergedFrom is not null)
        {
            writer.WritePropertyName("mergedFrom");
            JsonSerializer.Serialize(writer, value.MergedFrom, options);
        }
        foreach (var pair in value.Unknown)
        {
            writer.WritePropertyName(pair.Key);
            using var el = JsonDocument.Parse(pair.Value.ToString(Newtonsoft.Json.Formatting.None));
            el.RootElement.WriteTo(writer);
        }
        writer.WriteEndObject();
    }
}
#else
internal sealed class RegionProvenanceNewtonsoftConverter : JsonConverter<RegionProvenance>
{
    public override RegionProvenance? ReadJson(
        JsonReader reader,
        Type objectType,
        RegionProvenance? existingValue,
        bool hasExistingValue,
        JsonSerializer serializer)
    {
        var token = JToken.Load(reader);
        if (token.Type == JTokenType.Null) return null;
        if (token is not JObject obj)
            throw new JsonSerializationException("RegionProvenance must be a JSON object.");

        string? zone = null;
        string runId = "";
        string sourceRoomId = "";
        double sourceSqft = 0;
        Pe.Revit.Partition.Room? partition = null;
        string? originalTrace = null;
        RegionMeasurement? measurement = null;
        TakeoffRhvacLink? rhvac = null;
        string? geometryHash = null;
        string? wallHash = null;
        List<string> flags = [];
        List<string>? mergedFrom = null;
        var unknown = new Dictionary<string, JToken>(StringComparer.Ordinal);

        foreach (var prop in obj.Properties())
        {
            switch (prop.Name.ToLowerInvariant())
            {
                case "zone":
                    zone = prop.Value.Type == JTokenType.Null ? null : prop.Value.Value<string>();
                    break;
                case "runid":
                    runId = prop.Value.Type == JTokenType.Null ? "" : prop.Value.Value<string>() ?? "";
                    break;
                case "sourceroomid":
                    sourceRoomId = prop.Value.Type == JTokenType.Null ? "" : prop.Value.Value<string>() ?? "";
                    break;
                case "sourcesqft":
                    sourceSqft = prop.Value.Value<double>();
                    break;
                case "partition":
                    partition = prop.Value.Type == JTokenType.Null ? null : prop.Value.ToObject<Pe.Revit.Partition.Room>(serializer);
                    break;
                case "originaltrace":
                    originalTrace = prop.Value.Type == JTokenType.Null ? null : prop.Value.Value<string>();
                    break;
                case "measurement":
                    measurement = prop.Value.Type == JTokenType.Null ? null : prop.Value.ToObject<RegionMeasurement>(serializer);
                    break;
                case "r10":
                case "rhvac":
                    rhvac = prop.Value.Type == JTokenType.Null ? null : prop.Value.ToObject<TakeoffRhvacLink>(serializer);
                    break;
                case "geometryhash":
                    geometryHash = prop.Value.Type == JTokenType.Null ? null : prop.Value.Value<string>();
                    break;
                case "wallhash":
                    wallHash = prop.Value.Type == JTokenType.Null ? null : prop.Value.Value<string>();
                    break;
                case "flags":
                    flags = prop.Value.Type == JTokenType.Null ? [] : prop.Value.ToObject<List<string>>(serializer) ?? [];
                    break;
                case "mergedfrom":
                    mergedFrom = prop.Value.Type == JTokenType.Null ? null : prop.Value.ToObject<List<string>>(serializer);
                    break;
                default:
                    unknown[prop.Name] = prop.Value.DeepClone();
                    break;
            }
        }

        return new RegionProvenance(zone, runId, sourceRoomId, sourceSqft)
        {
            Partition = partition,
            OriginalTrace = originalTrace,
            Measurement = measurement,
            Rhvac = rhvac,
            GeometryHash = geometryHash,
            WallHash = wallHash,
            Flags = flags,
            MergedFrom = mergedFrom,
            Unknown = unknown,
        };
    }

    public override void WriteJson(JsonWriter writer, RegionProvenance? value, JsonSerializer serializer)
    {
        if (value is null)
        {
            writer.WriteNull();
            return;
        }
        writer.WriteStartObject();
        writer.WritePropertyName("zone");
        writer.WriteValue(value.Zone);
        writer.WritePropertyName("runId");
        writer.WriteValue(value.RunId);
        writer.WritePropertyName("sourceRoomId");
        writer.WriteValue(value.SourceRoomId);
        writer.WritePropertyName("sourceSqft");
        writer.WriteValue(value.SourceSqft);
        if (value.Partition is not null)
        {
            writer.WritePropertyName("partition");
            serializer.Serialize(writer, value.Partition);
        }
        if (value.OriginalTrace is not null)
        {
            writer.WritePropertyName("originalTrace");
            writer.WriteValue(value.OriginalTrace);
        }
        writer.WritePropertyName("measurement");
        serializer.Serialize(writer, value.Measurement);
        writer.WritePropertyName("r10");
        serializer.Serialize(writer, value.Rhvac);
        writer.WritePropertyName("geometryHash");
        writer.WriteValue(value.GeometryHash);
        writer.WritePropertyName("wallHash");
        writer.WriteValue(value.WallHash);
        writer.WritePropertyName("flags");
        serializer.Serialize(writer, value.Flags);
        if (value.MergedFrom is not null)
        {
            writer.WritePropertyName("mergedFrom");
            serializer.Serialize(writer, value.MergedFrom);
        }
        foreach (var pair in value.Unknown)
        {
            writer.WritePropertyName(pair.Key);
            pair.Value.WriteTo(writer);
        }
        writer.WriteEndObject();
    }
}
#endif

public sealed record ExistingRegion(long ElementId, string UniqueId, List<List<double[]>> Loops, double Sqft);

public sealed record ZoneRebind(
    IReadOnlyList<(RoomResult Room, ExistingRegion Existing)> Matched,
    IReadOnlyList<RoomResult> Unmatched,
    IReadOnlyList<ExistingRegion> Orphaned);

public static class ZoneMaterializer
{
    public static ZoneRebind Rebind(
        IReadOnlyList<RoomResult> rooms, IReadOnlyList<ExistingRegion> existing)
    {
        var claims = new List<(RoomResult Room, ExistingRegion Region, double AreaError)>();
        foreach (var room in rooms)
        foreach (var region in existing)
        {
            if (region.Sqft <= 0 || room.RawSqft <= 0) continue;
            double ratio = room.RawSqft / region.Sqft;
            if (ratio < 0.8 || ratio > 1.25) continue;
            if (!ZoneScope.ContainsEvenOdd(region.Loops,
                    room.LabelX, room.LabelY)) continue;
            claims.Add((room, region, Math.Abs(1 - ratio)));
        }
        var matched = new List<(RoomResult, ExistingRegion)>();
        var takenRooms = new HashSet<RoomResult>();
        var takenRegions = new HashSet<ExistingRegion>();
        foreach (var (room, region, _) in claims.OrderBy(c => c.AreaError))
        {
            if (takenRooms.Contains(room) || takenRegions.Contains(region)) continue;
            takenRooms.Add(room);
            takenRegions.Add(region);
            matched.Add((room, region));
        }
        return new ZoneRebind(
            matched,
            rooms.Where(r => !takenRooms.Contains(r)).ToList(),
            existing.Where(e => !takenRegions.Contains(e)).ToList());
    }

    internal static List<ExistingRegion> ReadExisting(Document doc, View view, RoomsRegionRecord record, string? zone, string role)
    {
        var found = new List<ExistingRegion>();
        foreach (var region in new FilteredElementCollector(doc, view.Id)
                     .OfClass(typeof(FilledRegion)).Cast<FilledRegion>())
        {
            var row = record[region.UniqueId];
            if (row == null || row.Role != role || row.Provenance.Zone != zone) continue;
            var loops = TakeoffAtlas.Boundaries(region);
            if (loops.Count == 0) continue;
            double sqft = region.get_Parameter(BuiltInParameter.HOST_AREA_COMPUTED)?.AsDouble()
                          ?? new ZoneScope { Loops = loops }.ExactGeometry().Area;
            found.Add(new ExistingRegion(region.Id.Value(), region.UniqueId, loops, sqft));
        }
        return found;
    }

    public sealed record MaterializeResult(
        int Created, int Held, int Rebound, int Orphaned, List<string> Failures);

    internal static MaterializeResult Materialize(
        Document doc, View view, RoomsRegionRecord record, double elevation, string zone, string runId,
        IReadOnlyList<RoomResult> accepted, IReadOnlyList<ResidueResult> held,
        Action<string> log)
    {
        var frType = new FilteredElementCollector(doc).OfClass(typeof(FilledRegionType))
            .Cast<FilledRegionType>().First();
        var existing = ReadExisting(doc, view, record, zone, TakeoffRecords.RoleRoomRegion);
        var existingHeld = ReadExisting(doc, view, record, zone, TakeoffRecords.RoleHeldResidue);
        bool firstRun = existing.Count == 0 && existingHeld.Count == 0;
        var rebind = Rebind(accepted, existing);
        var failures = new List<string>();
        var createdRegions = new List<FilledRegion>();
        int created = 0, heldDrawn = 0;

        foreach (var room in firstRun ? rebind.Unmatched : [])
        {
            try
            {
                var loops = Kernel.ToLoops(room.Polygon, room.Holes, elevation);
                if (loops.Count == 0) continue;
                var region = FilledRegion.Create(doc, frType.Id, view.Id, loops);
                record.Regions.Add(region.UniqueId, new(TakeoffRecords.RoleRoomRegion, new RoomFields(Type: "hall"),
                    new RegionProvenance(zone, runId, room.Id, room.RawSqft)
                        { Flags = room.Flags.ToList(), Partition = room.Partition }));
                createdRegions.Add(region);
                created++;
            }
            catch (Exception ex)
            {
                failures.Add($"{room.Id}: {ex.Message}");
            }
        }

        if (firstRun)
            foreach (var residue in held)
            {
                try
                {
                    var loops = Kernel.ToLoops(residue.Polygon, residue.Holes, elevation);
                    if (loops.Count == 0) continue;
                    var region = FilledRegion.Create(doc, frType.Id, view.Id, loops);
                    record.Regions.Add(region.UniqueId, new(TakeoffRecords.RoleHeldResidue, new RoomFields(),
                        new RegionProvenance(zone, runId, residue.Id, residue.RawSqft) { Partition = residue.Partition }));
                    heldDrawn++;
                }
                catch (Exception ex)
                {
                    failures.Add($"{residue.Id}: {ex.Message}");
                }
            }

        if (failures.Count > 0)
            foreach (var region in createdRegions)
            {
                var provenance = record[region.UniqueId]!.Provenance;
                if (!provenance.Flags.Contains("materialization-failure"))
                    provenance.Flags.Add("materialization-failure");
            }

        log($"[materialize] zone={zone} created={created} held={heldDrawn} " +
            $"rebound={rebind.Matched.Count} orphaned={rebind.Orphaned.Count} failures={failures.Count}");
        return new MaterializeResult(created, heldDrawn, rebind.Matched.Count,
            rebind.Orphaned.Count, failures);
    }
}
