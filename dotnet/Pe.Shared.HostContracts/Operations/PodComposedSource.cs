using System.ComponentModel;
using Newtonsoft.Json;
using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.HostContracts.Operations;

[Description(
    "The exact bytes one composition consumed, captured at its one read: the root (a saved member or a supplied\n" +
    "draft, with a pod id only when composition has actual pod context) and its ordered dependencies. A run stores these bytes; it never " +
    "rereads them.\n            ")]
public sealed record PodComposedSource(
    [property: JsonProperty(Required = Required.Always)] PodCapturedSourceData Root,
    [property: JsonProperty(Required = Required.Always)] List<PodConsumedSourceData> Dependencies);
