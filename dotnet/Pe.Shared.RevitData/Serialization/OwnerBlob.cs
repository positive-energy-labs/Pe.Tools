using System.Security.Cryptography;
using System.Text;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Pe.Shared.RevitData.Serialization;

public sealed record OwnerDescriptor(string Owner, int Version, Guid Guid, string Name, string Description,
    Func<OwnerBlobRead, string?> ValidateData) {
    public Func<OwnerBlobRead, string?> ValidateData { get; } = ValidateData ?? throw new ArgumentNullException(nameof(ValidateData));
}

[JsonConverter(typeof(Newtonsoft.Json.Converters.StringEnumConverter))]
public enum OwnerBlobStatus {
    Absent,
    Ok,
    Invalid,
    UnknownVersion
}

public sealed record OwnerBlobReplacement(string Owner, OwnerBlobStatus Status, string Reason, string RawUtf8Sha256);

public sealed record OwnerBlobRead(OwnerDescriptor Owner, OwnerBlobStatus Status, JObject? Data, string? Raw, string? Error) {
    public bool Newer { get; init; }

    public OwnerBlobReplacement? Replacement => !this.Newer && this.Status is OwnerBlobStatus.Invalid or OwnerBlobStatus.UnknownVersion
        ? new OwnerBlobReplacement(this.Owner.Owner, this.Status, this.Error!, OwnerBlob.HashRaw(this.Raw!))
        : null;
}

public static class OwnerBlob {
    public const int MaxBytes = 256 * 1024;

    public const int MaxDepth = 32;

    public static OwnerBlobRead Decode(OwnerDescriptor owner, string? raw) {
        if (string.IsNullOrWhiteSpace(raw))
            return new OwnerBlobRead(owner, OwnerBlobStatus.Absent, null, null, null);

        OwnerBlobRead Refused(OwnerBlobStatus status, string why) =>
            new(owner, status, null, raw, $"the stored {owner.Name} blob is unreadable ({why})");

        JToken root;
        try {
            using var reader = new JsonTextReader(new StringReader(raw!)) { MaxDepth = MaxDepth, DateParseHandling = DateParseHandling.None };
            root = JToken.Load(reader, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
            while (reader.Read())
                if (reader.TokenType != JsonToken.Comment)
                    return Refused(OwnerBlobStatus.Invalid, "has text after its JSON value");
        } catch (JsonException ex) {
            return Refused(OwnerBlobStatus.Invalid, $"is not strict JSON ({ex.Message})");
        }

        if (root is not JObject candidate || !candidate.ContainsKey("owner"))
            return new OwnerBlobRead(owner, OwnerBlobStatus.Absent, null, raw, null);

        if (root is not JObject envelope
            || envelope.Count != 3
            || envelope["owner"] is not JValue { Type: JTokenType.String } storedOwner
            || envelope["version"] is not JValue { Type: JTokenType.Integer } storedVersion
            || envelope["data"] is not JObject data)
            return Refused(OwnerBlobStatus.Invalid, "is not an {owner, version, data} envelope");
        if (!string.Equals((string?)storedOwner, owner.Owner, StringComparison.Ordinal))
            return Refused(OwnerBlobStatus.Invalid, $"belongs to owner '{(string?)storedOwner}', not '{owner.Owner}'");
        if ((storedVersion.Value is System.Numerics.BigInteger large ? large : (long)storedVersion) > owner.Version)
            return Refused(OwnerBlobStatus.UnknownVersion, $"a newer Pe wrote version {storedVersion}; update Pe") with { Newer = true };
        if (storedVersion.Value is not long version || version != owner.Version)
            return Refused(OwnerBlobStatus.UnknownVersion, $"is version {storedVersion}; this build reads version {owner.Version}");
        var read = new OwnerBlobRead(owner, OwnerBlobStatus.Ok, data, raw, null);
        return owner.ValidateData(read) is { } error
            ? read with { Status = OwnerBlobStatus.Invalid, Data = null, Error = error }
            : read;
    }

    public static string Encode(OwnerDescriptor owner, JObject data) {
        var text = new JObject { ["owner"] = owner.Owner, ["version"] = owner.Version, ["data"] = data }.ToString(Formatting.None);
        var bytes = Encoding.UTF8.GetByteCount(text);
        if (bytes > MaxBytes)
            throw new InvalidOperationException($"the {owner.Name} blob is {bytes} bytes; the cap is {MaxBytes} bytes");
        var back = Decode(owner, text);
        if (back.Status != OwnerBlobStatus.Ok || back.Data!.ToString(Formatting.None) != data.ToString(Formatting.None))
            throw new InvalidOperationException($"the {owner.Name} blob does not read back exactly ({back.Error ?? "the data changed"})");
        return text;
    }

    internal static string HashRaw(string raw) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(StoredFile.ModelRecordBytes(raw))).Replace("-", "").ToLowerInvariant();
    }

    public static string? Replace(OwnerBlobRead stored, JObject data, Action<OwnerBlobReplacement, string> recover,
        OwnerBlobReplacement? replacing = null) {
        if (stored.Newer)
            throw new InvalidOperationException(stored.Error);
        if (replacing is not null && (stored.Raw is null || replacing.Owner != stored.Owner.Owner ||
            !string.Equals(HashRaw(stored.Raw), replacing.RawUtf8Sha256, StringComparison.Ordinal)))
            throw new InvalidOperationException($"The stored '{stored.Owner.Name}' changed since replacement was planned.");
        if (replacing is not null && stored.Status is OwnerBlobStatus.Ok or OwnerBlobStatus.Absent)
            throw new InvalidOperationException($"The stored '{stored.Owner.Name}' is readable; replacement evidence cannot authorize recovery.");
        if (replacing is null && stored.Replacement is { } unreadable)
            throw new InvalidOperationException($"Preview before replacing '{stored.Owner.Name}': {unreadable.Reason}.");
        var text = Encode(stored.Owner, data);
        if (replacing is null && string.Equals(stored.Raw, text, StringComparison.Ordinal)) return null;
        if (replacing is not null) recover(replacing, stored.Raw!);
        return text;
    }

    public static OwnerValue<T> Parse<T>(this OwnerBlobRead read, Func<JObject, T?> parse) where T : class {
        if (read.Status == OwnerBlobStatus.Absent) return new OwnerValue<T>(null, null);
        if (read.Status != OwnerBlobStatus.Ok) return new OwnerValue<T>(null, read.Error);
        try {
            return parse(read.Data!) is { } value
                ? new OwnerValue<T>(value, null)
                : new OwnerValue<T>(null, $"the stored {read.Owner.Name} data is unreadable: it is empty");
        } catch (Exception ex) when (ex is InvalidOperationException or JsonException) {
            return new OwnerValue<T>(null, $"the stored {read.Owner.Name} data is unreadable ({ex.Message})");
        }
    }
}

public sealed record OwnerValue<T>(T? Value, string? Refusal) where T : class {
    public T? OrThrow() => this.Refusal is null ? this.Value : throw new InvalidOperationException(this.Refusal);
}

public sealed record ProjectHomePointer {
    [Pe.Shared.Product.NativeHome("projectHome")]
    private const string OwnerId = "3c1f6f0e-7d0b-4a53-9a55-6f2f0f1c7a11";

    public static readonly OwnerDescriptor Owner = new("project-home", 1,
        new Guid(OwnerId), "_PE_ProjectHome", "Pe.Tools project home pointer.",
        static read => Read(read).Refusal);

    private ProjectHomePointer(string path) => this.Path = path;

    public string Path { get; }

    public JObject ToData() => new() { ["path"] = this.Path };

    public static (ProjectHomePointer? Pointer, string? Error) Create(string? path) {
        if (string.IsNullOrEmpty(path)) return (null, "the project home path is empty");
        return ProductPathing.IsProjectPointer(path)
            ? (new ProjectHomePointer(path!), null)
            : (null, $"the project home path '{path}' is not a relative forward-slash path of stable folder names: no drive letter, backslash, empty, padded or dot-ended name, and no control or invisible formatting character");
    }

    public static OwnerValue<ProjectHomePointer> Read(OwnerBlobRead read) =>
        read.Parse(data => FromData(data) is { Pointer: { } pointer } ? pointer : throw new InvalidOperationException(FromData(data).Error));

    public static (ProjectHomePointer? Pointer, string? Error) FromData(JObject data) =>
        data.Count == 1 && data["path"] is JValue { Type: JTokenType.String } path
            ? Create((string?)path)
            : (null, "the project home data is not exactly { path: string }");
}

public sealed record ProjectStamp {
    public static readonly OwnerDescriptor Owner = new(ProjectHomePointer.Owner.Owner, 2,
        ProjectHomePointer.Owner.Guid, ProjectHomePointer.Owner.Name, "Pe.Tools project home, decision set and central path.",
        static read => Read(read).Refusal);

    private ProjectStamp(string path, string set, string central, string? from) =>
        (this.Path, this.Set, this.Central, this.From) = (path, set, central, from);

    public string Path { get; }
    public string Set { get; }
    public string Central { get; }
    public string? From { get; }

    public JObject ToData() => new() { ["path"] = this.Path, ["set"] = this.Set, ["central"] = this.Central, ["from"] = this.From is null ? JValue.CreateNull() : this.From };

    public static string MintSet() => Guid.NewGuid().ToString("N");

    private static bool IsSet(string? id) => id is { Length: 32 } && id.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f'));

    public static (ProjectStamp? Stamp, string? Error) Create(string? path, string? set, string? central, string? from = null) {
        var (pointer, error) = ProjectHomePointer.Create(path);
        if (pointer is null) return (null, error);
        if (!IsSet(set) || (from is not null && !IsSet(from)) || from == set)
            return (null, "a decision-set id is 32 lowercase hex digits, never a path, and a copy's source set differs from its own");
        return string.IsNullOrWhiteSpace(central)
            ? (null, "the central path stamped at binding is empty")
            : (new ProjectStamp(pointer.Path, set!, central!, from), null);
    }

    public const string CloudPrefix = "cloud:";

    public (ProjectStamp? Stamp, string? Error) At(string path) => Create(path, this.Set, this.Central, this.From);

    public (ProjectStamp? Stamp, string? Error) Answer(string? answer, string? central) => answer switch {
        _ when SameCentral(this.Central, central) => (null, "this model is where its stamp says it is; there is no moved-or-copy question to answer"),
        "moved" => Create(this.Path, this.Set, central, this.From),
        "copy" => Create(this.Path, MintSet(), central, this.Set),
        _ => (null, "answer 'moved' or 'copy'")
    };

    public static ProjectHomeGetData Report(OwnerBlobRead read, string? central, string? username) {
        if (Read(read).Value is { } stamp)
            return new(SameCentral(stamp.Central, central) ? "bound" : "moved-or-copy", stamp.Path, stamp.Set, stamp.From, username ?? "");
        var old = ProjectHomePointer.Read(OwnerBlob.Decode(ProjectHomePointer.Owner, read.Raw)).Value;
        return new(old is null ? "unbound" : "rebind", old?.Path, null, null, username ?? "");
    }

    public static bool SameCentral(string stamped, string? open) {
        if (string.IsNullOrWhiteSpace(open)) return true;
        var (a, b) = (Locate(stamped), Locate(open!));
        if (a.Root == b.Root || a.Root == CloudPrefix || b.Root == CloudPrefix)
            return a.Root == b.Root && a.Tail.SequenceEqual(b.Tail, StringComparer.OrdinalIgnoreCase);
        var (shorter, longer) = a.Tail.Length <= b.Tail.Length ? (a.Tail, b.Tail) : (b.Tail, a.Tail);
        return shorter.Length > 0 && longer.Skip(longer.Length - shorter.Length).SequenceEqual(shorter, StringComparer.OrdinalIgnoreCase);
    }

    private static (string Root, string[] Tail) Locate(string central) {
        if (central.StartsWith(CloudPrefix, StringComparison.OrdinalIgnoreCase))
            return (CloudPrefix, [central.Substring(CloudPrefix.Length).Trim()]);
        var path = central.Trim().Replace('/', '\\');
        var parts = path.Split(['\\'], StringSplitOptions.RemoveEmptyEntries);
        return path.StartsWith(@"\\", StringComparison.Ordinal) ? ("unc", parts.Skip(1).ToArray())
            : parts.Length > 0 && parts[0].Length == 2 && parts[0][1] == ':' ? (parts[0].ToUpperInvariant(), parts.Skip(1).ToArray())
            : ("", parts);
    }

    public static OwnerValue<ProjectStamp> Read(OwnerBlobRead read) =>
        read.Parse(data => FromData(data) is { Stamp: { } stamp } ? stamp : throw new InvalidOperationException(FromData(data).Error));

    public static (ProjectStamp? Stamp, string? Error) FromData(JObject data) =>
        data.Count == 4 && data["path"] is JValue { Type: JTokenType.String } path
            && data["set"] is JValue { Type: JTokenType.String } set
            && data["central"] is JValue { Type: JTokenType.String } central
            && data["from"] is JValue { Type: JTokenType.String or JTokenType.Null } from
            ? Create((string?)path, (string?)set, (string?)central, (string?)from)
            : (null, "the project stamp data is not exactly { path, set, central, from }");
}
