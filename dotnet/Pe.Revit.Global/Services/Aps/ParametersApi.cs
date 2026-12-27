#if NET8_0_OR_GREATER
using System.Text.Json;
using System.Text.Json.Serialization;
#else
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
#endif

namespace Pe.Revit.Global.Services.Aps;

public class ParametersApi {
    public class Pagination {
        [UsedImplicitly] public int Offset { get; init; }
        [UsedImplicitly] public int Limit { get; init; }
        [UsedImplicitly] public int TotalResults { get; init; }
    }

    public class Groups {
        [UsedImplicitly] public Pagination? Pagination { get; init; }
        [UsedImplicitly] public List<GroupResults>? Results { get; init; }

        public class GroupResults {
            [UsedImplicitly] public string? Id { get; init; }
            [UsedImplicitly] public string? Title { get; init; }
            [UsedImplicitly] public string? Description { get; init; }
            [UsedImplicitly] public string? CreatedBy { get; init; }
            [UsedImplicitly] public string? CreatedAt { get; init; }
            [UsedImplicitly] public string? UpdatedBy { get; init; }
            [UsedImplicitly] public string? UpdatedAt { get; init; }
        }
    }

    public class Collections {
        [UsedImplicitly] public Pagination? Pagination { get; init; }

        [UsedImplicitly] public List<CollectionResults>? Results { get; init; }

        public class CollectionResults {
            [UsedImplicitly] public string? Id { get; init; }
            [UsedImplicitly] public string? Title { get; init; }
            [UsedImplicitly] public string? Description { get; init; }
            [UsedImplicitly] public FieldId? Group { get; init; }
            [UsedImplicitly] public FieldId? Account { get; init; }
            [UsedImplicitly] public bool IsArchived { get; init; }
            [UsedImplicitly] public string? CreatedBy { get; init; }
            [UsedImplicitly] public string? CreatedAt { get; init; }
            [UsedImplicitly] public string? UpdatedBy { get; init; }
            [UsedImplicitly] public string? UpdatedAt { get; init; }

            public class FieldId {
                [UsedImplicitly] public string? Id { get; init; }
            }
        }
    }

    public class Parameters {
        [UsedImplicitly] public Pagination? Pagination { get; init; }
        [UsedImplicitly] public List<ParametersResult>? Results { get; set; }

        public class ParametersResult {
            private ParameterDownloadOpts? _downloadOptions;
            [UsedImplicitly] public string? Id { get; set; }
            [UsedImplicitly] public string? Name { get; init; }
            [UsedImplicitly] public string? Description { get; init; }
            [UsedImplicitly] public string? SpecId { get; init; }
            [UsedImplicitly] public string? ValueTypeId { get; init; }
            [UsedImplicitly] public bool ReadOnly { get; init; }

            [UsedImplicitly] public List<RawMetadataValue>? Metadata { get; init; }

            [UsedImplicitly] public string? CreatedBy { get; init; }
            [UsedImplicitly] public string? CreatedAt { get; init; }

            [JsonIgnore]
            public bool IsArchived =>
                this.Metadata?.Any(m => m.Id == "isArchived" && IsTrue(m.Value)) == true;

            private static bool IsTrue(object? value) => value switch {
                bool b => b,
#if NET8_0_OR_GREATER
                JsonElement { ValueKind: JsonValueKind.True } => true,
#else
                JValue { Value: bool b } => b,
#endif
                _ => false
            };

            private static string? AsString(object? value) => value switch {
                string s => s,
#if NET8_0_OR_GREATER
                JsonElement { ValueKind: JsonValueKind.String } el => el.GetString(),
#else
                JValue { Value: string s } => s,
#endif
                _ => null
            };

            [JsonIgnore]
            public ParameterDownloadOpts DownloadOptions => this._downloadOptions ??= new ParameterDownloadOpts(this);

            public class RawMetadataValue {
                [UsedImplicitly] public string? Id { get; init; }
                [UsedImplicitly] public object? Value { get; init; }
            }

            public class ParameterDownloadOpts {
                private readonly List<MetadataBinding>? _categories;
                private readonly string? _groupId;
                private readonly string? _guidText;
                private readonly ParametersResult _parent;
                public readonly bool IsInstance;
                public readonly bool Visible;
                private DefinitionGroup? _cachedDefinitionGroup;

                private ExternalDefinition? _externalDefinition;
                private ForgeTypeId? _groupTypeId;
                private Guid? _guid;
                private ForgeTypeId? _parameterTypeId;
                private ForgeTypeId? _specTypeId;

                public ParameterDownloadOpts(ParametersResult parent) {
                    this._parent = parent;

                    if (parent.Metadata != null) {
                        foreach (var item in parent.Metadata) {
                            _ = item.Id switch {
                                "isHidden" => this.Visible = !IsTrue(item.Value),
                                "instanceTypeAssociation" => this.IsInstance =
                                    AsString(item.Value) is not { } s ||
                                    s.Equals("INSTANCE", StringComparison.OrdinalIgnoreCase),
                                "categories" => this._categories = ReadMetadataBindings(item.Value),
                                "group" => this._groupId = ReadMetadataBinding(item.Value)?.Id,
                                _ => default(object)
                            };
                        }
                    }

                    var typeIdParts = parent.Id?.Split(':');
                    if (typeIdParts?.Length >= 2)
                        this._guidText = TryExtractGuidText(typeIdParts[1]);
                }

                private static string? TryExtractGuidText(string parameterPart) {
                    if (Guid.TryParse(parameterPart, out _))
                        return parameterPart;

                    if (parameterPart.Length >= 36 && Guid.TryParse(parameterPart[..36], out _))
                        return parameterPart[..36];

                    var dashIndex = parameterPart.IndexOf('-');
                    return dashIndex > 0 ? parameterPart[..dashIndex] : parameterPart;
                }

                private static List<MetadataBinding>? ReadMetadataBindings(object? value) => value switch {
                    List<MetadataBinding> bindings => bindings,
#if NET8_0_OR_GREATER
                    JsonElement { ValueKind: JsonValueKind.Array } el =>
                        JsonSerializer.Deserialize<List<MetadataBinding>>(el.GetRawText(), Aps.Parameters.JsonOptions),
#else
                    JArray array => array.ToObject<List<MetadataBinding>>(),
#endif
                    _ => null
                };

                private static MetadataBinding? ReadMetadataBinding(object? value) => value switch {
                    MetadataBinding binding => binding,
#if NET8_0_OR_GREATER
                    JsonElement { ValueKind: JsonValueKind.Object } el =>
                        JsonSerializer.Deserialize<MetadataBinding>(el.GetRawText(), Aps.Parameters.JsonOptions),
#else
                    JObject obj => obj.ToObject<MetadataBinding>(),
#endif
                    _ => null
                };

                public ForgeTypeId GetParameterTypeId() =>
                    this._parameterTypeId ??= new ForgeTypeId(this._parent.Id ?? "");

                public ForgeTypeId GetGroupTypeId() => this._groupTypeId ??=
                    new ForgeTypeId(this._groupId ?? "") == new ForgeTypeId("autodesk.parameter:group-1.0.0")
                        ? new ForgeTypeId("") : new ForgeTypeId(this._groupId ?? "");
                public ForgeTypeId GetSpecTypeId() => this._specTypeId ??= new ForgeTypeId(this._parent.SpecId ?? "");

                public Guid GetGuid() {
                    if (this._guid.HasValue) return this._guid.Value;

                    if (string.IsNullOrEmpty(this._guidText) || !Guid.TryParse(this._guidText, out var guid)) {
                        throw new ArgumentException(
                            $"Could not extract GUID from parameter ID: {this._parent.Id}");
                    }

                    this._guid = guid;
                    return guid;
                }

                public ExternalDefinition? GetExternalDefinition(DefinitionGroup group) {
                    if (this._externalDefinition != null && this._cachedDefinitionGroup == group)
                        return this._externalDefinition;

                    try {
                        this._externalDefinition = group.Definitions.Create(
                            new ExternalDefinitionCreationOptions(this._parent.Name ?? "", this.GetSpecTypeId()) {
                                GUID = this.GetGuid(),
                                Visible = this.Visible,
                                UserModifiable = !this._parent.ReadOnly,
                                Description = this._parent.Description ?? ""
                            }) as ExternalDefinition;
                    } catch (Exception ex) {
                        this._externalDefinition =
                            group.Definitions.get_Item(this._parent.Name ?? "") as ExternalDefinition
                            ?? throw new Exception(
                                $"Failed to create external definition for parameter {this._parent.Name}: {ex.Message}");
                    }

                    this._cachedDefinitionGroup = group;
                    return this._externalDefinition;
                }

                public ISet<ElementId>? CategorySet(Autodesk.Revit.DB.Document doc) =>
                    this._categories?.Any() == true
                        ? MapCategoriesToElementIds(doc, this._categories)
                        : null;

                private static ISet<ElementId> MapCategoriesToElementIds(
                    Autodesk.Revit.DB.Document doc,
                    List<MetadataBinding> categories
                ) {
                    var categorySet = new HashSet<ElementId>();

                    foreach (var binding in categories) {
                        var categoryName = ExtractCategoryNameFromApsId(binding.Id ?? string.Empty);
                        if (string.IsNullOrEmpty(categoryName)) continue;

                        var elementId = GetRevitCategoryElementId(doc, categoryName);
                        if (elementId != null) _ = categorySet.Add(elementId);
                    }

                    return categorySet;
                }

                private static string? ExtractCategoryNameFromApsId(string categoryId) {
                    if (string.IsNullOrEmpty(categoryId)) return null;

                    var colonIndex = categoryId.LastIndexOf(':');
                    var hyphenIndex = categoryId.LastIndexOf('-');

                    return colonIndex >= 0 && hyphenIndex > colonIndex
                        ? categoryId.Substring(colonIndex + 1, hyphenIndex - colonIndex - 1)
                        : null;
                }

                private static ElementId?
                    GetRevitCategoryElementId(Autodesk.Revit.DB.Document doc, string categoryName) {
                    try {
                        foreach (BuiltInCategory bic in Enum.GetValues(typeof(BuiltInCategory))) {
                            try {
                                var category = Category.GetCategory(doc, bic);
                                if (category?.Name?.Contains(categoryName, StringComparison.OrdinalIgnoreCase) == true)
                                    return category.Id;
                            } catch {
                            }
                        }

                        return null;
                    } catch (Exception ex) {
                        throw new Exception($"Failed to map category '{categoryName}' to Revit category: {ex.Message}");
                    }
                }

                public class MetadataBinding {
                    [UsedImplicitly] public string? BindingId { get; init; }
                    [UsedImplicitly] public string? Id { get; init; }
                }
            }
        }
    }
}