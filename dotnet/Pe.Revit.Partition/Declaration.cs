using Newtonsoft.Json.Linq;
using Pe.Revit.Parameters;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.RevitData.Space;
#if NET8_0_OR_GREATER
using System.Text.Json;
using System.Text.Json.Serialization;
#else
using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;
#endif

namespace Pe.Revit.Partition;

#if NET8_0_OR_GREATER
[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow)]
[JsonSerializable(typeof(EnclosureDeclaration.Declared))]
internal sealed partial class EnclosureDeclarationJsonContext : JsonSerializerContext;
#endif

public static class EnclosureDeclaration {
    [Pe.Shared.Product.NativeHome("partitionEnclosure")]
    private const string OwnerId = "b7e0c1d4-51aa-4a01-9f4e-2f6f1a0c9006";

    public static readonly OwnerDescriptor Owner = new("partition-enclosure", 1,
        new Guid(OwnerId), "_PE_PartitionEnclosure",
        "Pe partition enclosure declaration (which categories and DWG layers draw enclosure).",
        static read => Parse(read).Refusal);

    public static bool IsBound(Document document) {
        var element = SharedParameterElement.Lookup(document, Owner.Guid);
        return element is not null && document.ParameterBindings.Contains(element.GetDefinition());
    }

    public static (Enclosure Enclosure, string Source) Read(Document document) {
        OwnerBlobRead read;
        try {
            read = OwnerBlobStore.Read(document, Owner);
        } catch (Autodesk.Revit.Exceptions.ApplicationException) {
            return (Enclosure.Default, "default: enclosure parameter unreadable on this document");
        }

        if (read.Status == OwnerBlobStatus.Absent)
            return (Enclosure.Default, IsBound(document)
                ? "default: enclosure parameter is bound but unset"
                : "default: enclosure parameter is not bound on this document");
        var parsed = Parse(read);
        return parsed.Value is { } declared
            ? (declared.ToEnclosure(), $"declared: {Owner.Name} on Project Information")
            : (Enclosure.Default, "default: " + parsed.Refusal);
    }

    public static void WriteDefaultIfAbsent(Document document) {
        if (string.IsNullOrWhiteSpace(OwnerBlobStore.Read(document, Owner).Raw))
            _ = OwnerBlobStore.Write(document, Owner, Encode(Enclosure.Default));
    }

    public static void Write(Document document, Enclosure enclosure) {
        _ = OwnerBlobStore.WriteWithoutPreview(document, Owner, Encode(enclosure));
    }

#if NET8_0_OR_GREATER
    private static JObject Encode(Enclosure enclosure) =>
        JObject.Parse(JsonSerializer.Serialize(Declared.From(enclosure), EnclosureDeclarationJsonContext.Default.Declared));

    internal static OwnerValue<Declared> Parse(OwnerBlobRead read) =>
        read.Parse(data => JsonSerializer.Deserialize(data.ToString(Newtonsoft.Json.Formatting.None), EnclosureDeclarationJsonContext.Default.Declared) is { } d
            && (d.SolidCategories is not null || d.RibbonLayers is not null)
            ? d
            : throw new InvalidOperationException("the enclosure declaration names no categories and no layers"));
#else
    private static readonly JsonSerializerSettings Net48Settings = new() {
        ContractResolver = new CamelCasePropertyNamesContractResolver(),
        NullValueHandling = NullValueHandling.Ignore,
        MissingMemberHandling = MissingMemberHandling.Error
    };

    private static JObject Encode(Enclosure enclosure) =>
        JObject.Parse(JsonConvert.SerializeObject(Declared.From(enclosure), Net48Settings));

    internal static OwnerValue<Declared> Parse(OwnerBlobRead read) =>
        read.Parse(data => JsonConvert.DeserializeObject<Declared>(data.ToString(Formatting.None), Net48Settings) is { } d
            && (d.SolidCategories is not null || d.RibbonLayers is not null)
            ? d
            : throw new InvalidOperationException("the enclosure declaration names no categories and no layers"));
#endif

    internal sealed class Declared {
        public string[]? SolidSources { get; set; }
        public string[]? SolidCategories { get; set; }
        public string[]? RibbonLayers { get; set; }

        public static Declared From(Enclosure e) => new() {
            SolidSources = e.Solids.Sources?.Select(s => s.ToString()).ToArray(),
            SolidCategories = e.Solids.Categories?.ToArray(),
            RibbonLayers = e.Ribbons.Layers?.ToArray(),
        };

        public Enclosure ToEnclosure() {
            var sources = this.SolidSources is null
                ? Enclosure.Default.Solids.Sources
                : this.SolidSources.Select(s => Enum.TryParse<SourceKind>(s, true, out var k) ? k : SourceKind.IfcLink)
                    .Distinct().ToArray();
            return new Enclosure(
                new Filter(sources, this.SolidCategories ?? Enclosure.Default.Solids.Categories,
                    [PrimKind.Solid, PrimKind.Mesh]),
                new Filter(null, null, [PrimKind.Curve2D],
                    this.RibbonLayers ?? Enclosure.Default.Ribbons.Layers));
        }
    }
}
