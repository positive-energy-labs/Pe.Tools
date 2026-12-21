using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Revit.Takeoff;

public sealed class SystemRegistry
{
    [Pe.Shared.Product.NativeHome("takeoffRegistry")]
    private const string OwnerId = "b7e0c1d4-51aa-4a01-9f4e-2f6f1a0c9004";

    public static readonly OwnerDescriptor Owner = new("takeoff-systems", 1,
        new Guid(OwnerId), "_PE_TakeoffSystemRegistry",
        "Versioned Pe takeoff System registry (GUID <-> tag).",
        static read => Read(read).Refusal);

    public List<SystemEntry> Systems = new();

    public JObject ToData()
    {
        Validate();
        return new JObject
        {
            ["systems"] = new JArray(this.Systems.Select(s => new JObject { ["guid"] = s.Guid.ToString("D"), ["tag"] = s.Tag })),
        };
    }

    private static SystemRegistry FromData(JObject data)
    {
        if (data.Count != 1 || data["systems"] is not JArray systems)
            throw new InvalidOperationException("registry data is not exactly { systems: [...] }");
        var registry = new SystemRegistry();
        foreach (var item in systems)
        {
            if (item is not JObject { Count: 2 } entry
                || entry["guid"] is not JValue { Type: JTokenType.String } guid
                || !Guid.TryParse((string?)guid, out var parsed)
                || entry["tag"] is not JValue { Type: JTokenType.String } tag)
                throw new InvalidOperationException("a registry entry is not exactly { guid, tag }");
            registry.Systems.Add(new SystemEntry { Guid = parsed, Tag = (string)tag! });
        }
        registry.Validate();
        return registry;
    }

    public static OwnerValue<SystemRegistry> Read(OwnerBlobRead read) => read.Parse(FromData);

    public SystemEntry Register(string tag)
    {
        string trimmed = ValidTag(tag);
        if (FindByTag(trimmed) != null)
            throw new InvalidOperationException($"tag '{trimmed}' is already registered");
        var entry = new SystemEntry { Guid = Guid.NewGuid(), Tag = trimmed };
        this.Systems.Add(entry);
        return entry;
    }

    public void Rename(Guid guid, string newTag)
    {
        string trimmed = ValidTag(newTag);
        var entry = this.Systems.FirstOrDefault(s => s.Guid == guid)
                    ?? throw new InvalidOperationException($"no system {guid} in the registry");
        var clash = FindByTag(trimmed);
        if (clash != null && clash.Guid != guid)
            throw new InvalidOperationException($"tag '{trimmed}' already names system {clash.Guid}");
        entry.Tag = trimmed;
    }

    public SystemEntry? FindByTag(string tag) =>
        this.Systems.FirstOrDefault(s => string.Equals(s.Tag, tag.Trim(), StringComparison.OrdinalIgnoreCase));

    public TagReconciliation Reconcile(IEnumerable<string> observedTags)
    {
        var observed = observedTags
            .Select(t => t.Trim())
            .Where(t => t.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var resolved = new Dictionary<string, Guid>(StringComparer.OrdinalIgnoreCase);
        var appeared = new List<string>();
        foreach (string tag in observed)
        {
            var entry = FindByTag(tag);
            if (entry != null) resolved[tag] = entry.Guid;
            else appeared.Add(tag);
        }
        var vanished = this.Systems
            .Where(s => !observed.Contains(s.Tag, StringComparer.OrdinalIgnoreCase))
            .ToList();
        var candidates = vanished.Count is > 0 and <= 5 && appeared.Count is > 0 and <= 5
            ? vanished.SelectMany(v => appeared.Select(a => (From: v, To: a))).ToList()
            : new List<(SystemEntry From, string To)>();
        return new TagReconciliation(resolved, appeared, vanished, candidates);
    }

    private void Validate()
    {
        foreach (var entry in this.Systems)
        {
            if (entry.Guid == Guid.Empty)
                throw new InvalidOperationException($"registry entry '{entry.Tag}' has an empty GUID");
            _ = ValidTag(entry.Tag);
        }
        var dupGuid = this.Systems.GroupBy(s => s.Guid).FirstOrDefault(g => g.Count() > 1);
        if (dupGuid != null)
            throw new InvalidOperationException($"duplicate system GUID {dupGuid.Key}");
        var dupTag = this.Systems
            .GroupBy(s => s.Tag, StringComparer.OrdinalIgnoreCase)
            .FirstOrDefault(g => g.Count() > 1);
        if (dupTag != null)
            throw new InvalidOperationException($"duplicate system tag '{dupTag.Key}'");
    }

    private static string ValidTag(string tag)
    {
        string trimmed = tag?.Trim() ?? "";
        if (trimmed.Length == 0)
            throw new InvalidOperationException("a system tag cannot be empty");
        return trimmed;
    }
}

public sealed class SystemEntry
{
    public Guid Guid;
    public string Tag = "";
}

public sealed record TagReconciliation(
    IReadOnlyDictionary<string, Guid> Resolved,
    IReadOnlyList<string> Appeared,
    IReadOnlyList<SystemEntry> Vanished,
    IReadOnlyList<(SystemEntry From, string To)> RenameCandidates)
{
    public bool NeedsHuman => this.Appeared.Count > 0 || this.Vanished.Count > 0;
}

public static class SystemTags
{
    public static (List<string> Tags, List<string> Warnings) Parse(string? raw)
    {
        var tags = new List<string>();
        var warnings = new List<string>();
        foreach (string piece in (raw ?? "").Split(',', ';'))
        {
            string tag = piece.Trim();
            if (tag.Length == 0) continue;
            tags.Add(tag);
            var parts = tag.Split('-');
            if (parts.Length >= 3 && parts.Skip(1).All(p => p.All(char.IsDigit) && p.Length > 0))
                warnings.Add($"'{tag}' looks like a range form — expand it explicitly (e.g. UH-2, UH-3, UH-4)");
        }
        return (tags, warnings);
    }
}
