using Newtonsoft.Json;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;

namespace Pe.Shared.RevitData.Families;

[Description("Resolve current placements across every type of one exactly identified loaded family.")]
public sealed record FamilyInstanceReferencesRequest(
    [property: Range(typeof(long), "1", "9007199254740991")]
    long FamilyId,
    [property: Required, MinLength(1), RegularExpression(@".*\S.*")]
    string FamilyUniqueId,
    [property: Range(1, 1000), DefaultValue(500), JsonProperty(DefaultValueHandling = DefaultValueHandling.Populate)]
    int MaxResults = 500
);

[Description(
    "Echoes the requested family identity; error issues mean it was not resolved.\n" +
    "Empty or truncated placements must not authorize Select or Selection Box.\n            ")]
public sealed record FamilyInstanceReferencesData(
    long FamilyId,
    string FamilyUniqueId,
    IReadOnlyList<ElementContextElementRef> Instances,
    RevitDataResultPage Page,
    IReadOnlyList<RevitDataIssue> Issues
);
