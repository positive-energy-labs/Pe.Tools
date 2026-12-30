using Newtonsoft.Json.Linq;
using Pe.Revit.Json;

namespace Pe.Revit.Scripting.Context;

internal sealed class ScriptResult {
    public JToken? Data { get; private set; }

    public void Set(object? value) {
        if (this.Data is not null) throw new InvalidOperationException("Result(...) may only be called once per execution.");
        try {
            this.Data = value switch {
                null => JValue.CreateNull(),
                JToken token => token.DeepClone(),
                _ => JToken.Parse(CollectibleJson.Serialize(value, value.GetType()))
            };
        } catch (Exception ex) {
            throw new InvalidOperationException(
                $"Result(...) could not serialize the value to JSON: {ex.Message}. Pass a plain data object (anonymous type, dictionary, or DTO) without Revit API objects.", ex);
        }
    }
}
