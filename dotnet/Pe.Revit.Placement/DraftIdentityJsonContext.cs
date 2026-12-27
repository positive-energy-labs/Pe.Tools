#if NET8_0_OR_GREATER
using System.Text.Json.Serialization;

namespace Pe.Revit.Placement;

[JsonSourceGenerationOptions(
    PropertyNameCaseInsensitive = true,
    NumberHandling = JsonNumberHandling.AllowNamedFloatingPointLiterals)]
[JsonSerializable(typeof(SolveDto))]
internal sealed partial class DraftIdentityJsonContext : JsonSerializerContext;
#endif
