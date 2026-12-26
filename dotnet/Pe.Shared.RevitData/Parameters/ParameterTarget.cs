using System.ComponentModel;
using Newtonsoft.Json;

namespace Pe.Shared.RevitData;

[Description(
    "Mutation evidence for one native parameter: what a reviewer saw, and what a writer compares against a fresh\n" +
    "read before writing. Schedule cells carry one per target; parameter edits carry one as Expected.\n" +
    "UniqueId names the element. ElementId is for display and lookup: a synchronize can change it.\n            ")]
public sealed record ParameterTarget(
    [property: JsonProperty(Required = Required.Always)] long ElementId,
    [property: JsonProperty(Required = Required.Always)] string UniqueId,
    [property: JsonProperty(Required = Required.Always)] long ParameterId,
    string? ParameterName,
    [property: JsonProperty(Required = Required.Always)] RequestedParameterStorageType StorageType,
    [property: JsonProperty(Required = Required.Always)] bool IsReadOnly,
    [property: JsonProperty(Required = Required.Always)] bool HasValue,
    [property: JsonProperty(Required = Required.AllowNull, NullValueHandling = NullValueHandling.Include)] string? RawValue,
    string? ElementLabel = null,
    [property: System.ComponentModel.DataAnnotations.RegularExpression("^(instance|type)$")] string? Scope = null,
    string? DisplayValue = null,
    ParameterIdentity? Identity = null,
    string? SpecTypeId = null,
    MeasuredDisplayUnit? DisplayUnit = null,
    string? ReadOnlyReason = null,
    string? DocumentKey = null
);
