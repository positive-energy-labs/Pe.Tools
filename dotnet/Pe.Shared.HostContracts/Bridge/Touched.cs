using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.HostContracts.Bridge;

public sealed record ViewRef(string DocumentKey, string UniqueId, long Id);

[JsonConverter(typeof(StringEnumConverter))]
public enum ViewLeftover {
    [EnumMember(Value = "crop")] Crop,
    [EnumMember(Value = "scopeBox")] ScopeBox,
    [EnumMember(Value = "annotationCrop")] AnnotationCrop,
    [EnumMember(Value = "sheetFilter")] SheetFilter,
    [EnumMember(Value = "phase")] Phase,
    [EnumMember(Value = "phaseFilter")] PhaseFilter
}

public sealed record ViewLeft(ViewRef View, List<ViewLeftover> Left);

[JsonConverter(typeof(StringEnumConverter))]
public enum TouchedUnknownReason {
    [EnumMember(Value = "lost-response")] LostResponse,
    [EnumMember(Value = "cancelled-mid-effect")] CancelledMidEffect,
    [EnumMember(Value = "process-exit")] ProcessExit,
    [EnumMember(Value = "posted-command")] PostedCommand,
    [EnumMember(Value = "overlapped")] Overlapped
}

[JsonConverter(typeof(TouchedConverter))]
public abstract record Touched {
    private Touched() { }
    public abstract string Kind { get; }

    private static int Count(int value) =>
        value >= 0 ? value : throw new ArgumentOutOfRangeException(nameof(value), value, "A change count is never negative.");

    public sealed record None : Touched {
        public override string Kind => "none";
    }

    public sealed record RolledBack : Touched {
        public override string Kind => "rolledBack";
    }

    public sealed record Restored(List<ViewRef> Views) : Touched {
        public override string Kind => "restored";
    }

    public sealed record RestoreFailed : Touched {
        public RestoreFailed(List<ViewLeft> views) =>
            this.Views = views.Count != 0 ? views : throw new ArgumentException("restoreFailed names at least one view.", nameof(views));

        public List<ViewLeft> Views { get; }
        public override string Kind => "restoreFailed";
    }

    public sealed record Wrote(List<string> Transactions, int Added, int Modified, int Deleted) : Touched {
        public int Added { get; } = Count(Added);
        public int Modified { get; } = Count(Modified);
        public int Deleted { get; } = Count(Deleted);
        public override string Kind => "wrote";
    }

    public sealed record Unauthorized(List<string> Transactions, int Added, int Modified, int Deleted) : Touched {
        public int Added { get; } = Count(Added);
        public int Modified { get; } = Count(Modified);
        public int Deleted { get; } = Count(Deleted);
        public override string Kind => "unauthorized";
    }

    public sealed record Unknown(TouchedUnknownReason Reason) : Touched {
        public override string Kind => "unknown";
    }
}

public sealed record OpReceiptResponse {
    private OpReceiptResponse(Touched touched) => this.Touched = touched;

    public JRaw? Payload { get; private init; }
    public Touched Touched { get; }
    public JRaw? Evidence { get; private init; }
    public string? Error { get; private init; }
    public int? StatusCode { get; private init; }
    public string? Outcome { get; private init; }

    public static OpReceiptResponse Ok(JRaw? payload, Touched touched, JRaw? evidence = null) =>
        (touched ?? throw new ArgumentNullException(nameof(touched))) is Touched.Unauthorized
            ? throw new ArgumentException("A success cannot carry touched: unauthorized; that call fails.", nameof(touched))
            : new OpReceiptResponse(touched) { Payload = payload ?? new JRaw("null"), Evidence = evidence };

    public static OpReceiptResponse Failed(string error, int statusCode, Touched touched, string? outcome = null) =>
        new(touched ?? throw new ArgumentNullException(nameof(touched))) {
            Error = error ?? throw new ArgumentNullException(nameof(error)), StatusCode = statusCode, Outcome = outcome
        };

    private static readonly JsonSerializerSettings Json = new() {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy() }
    };

    public string ToJson() => JsonConvert.SerializeObject(this, Json);
}

public sealed class TouchedConverter : JsonConverter<Touched> {
    public override bool CanWrite => false;

    public override void WriteJson(JsonWriter writer, Touched? value, JsonSerializer serializer) =>
        throw new NotSupportedException();

    public override Touched? ReadJson(JsonReader reader, Type objectType, Touched? existingValue, bool hasExistingValue,
        JsonSerializer serializer) {
        if (reader.TokenType == JsonToken.Null) return null;
        var json = JObject.Load(reader);
        T Get<T>(string name) =>
            (json.GetValue(name, StringComparison.OrdinalIgnoreCase)
             ?? throw new JsonSerializationException($"touched is missing '{name}'")).ToObject<T>(serializer)!;
        var kind = Get<string>("kind");
        return kind switch {
            "none" => new Touched.None(),
            "rolledBack" => new Touched.RolledBack(),
            "restored" => new Touched.Restored(Get<List<ViewRef>>("views")),
            "restoreFailed" => new Touched.RestoreFailed(Get<List<ViewLeft>>("views")),
            "wrote" => new Touched.Wrote(Get<List<string>>("transactions"), Get<int>("added"), Get<int>("modified"), Get<int>("deleted")),
            "unauthorized" => new Touched.Unauthorized(Get<List<string>>("transactions"), Get<int>("added"), Get<int>("modified"), Get<int>("deleted")),
            "unknown" => new Touched.Unknown(Get<TouchedUnknownReason>("reason")),
            _ => throw new JsonSerializationException($"Unknown touched kind '{kind}'")
        };
    }
}
