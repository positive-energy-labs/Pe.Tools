using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using Pe.Revit.Scripting.Storage;
#if NET8_0_OR_GREATER
using System.Text.Json;
#endif

namespace Pe.Revit.Scripting.Context;

public sealed class RevitScriptContext(
    UIApplication app,
    UIDocument? uidoc,
    Document? doc,
    IReadOnlyList<ElementId> selection,
    string revitVersion,
    ScriptArtifactWriter artifacts,
    CancellationToken cancellationToken = default,
    Action<string>? outputWriter = null,
    Action<string>? notificationSink = null,
    JObject? input = null,
    string? podFolder = null
) {
    private const int MaxResultCharacters = 1024 * 1024;

    private readonly Action<string>? _notificationSink = notificationSink;
    private readonly Action<string>? _outputWriter = outputWriter;
    private bool _resultSet;
    internal List<(bool IsError, string Message)> TransactionMessages { get; } = [];
    internal Action<FailuresAccessor, FailureMessageAccessor>? ObserveFailure { get; set; }

    public UIApplication App { get; } = app;
    public UIDocument? UiDocument { get; } = uidoc;
    public Document? Document { get; } = doc;
    public IReadOnlyList<ElementId> Selection { get; } = selection;
    public string RevitVersion { get; } = revitVersion;
    public ScriptArtifactWriter Artifacts { get; } = artifacts;
    public CancellationToken CancellationToken { get; } = cancellationToken;

    public JObject Input { get; } = input ?? new JObject();

    public string? PodFolder { get; } = podFolder;

    public T Arg<T>(string name, bool hasFallback = false, T fallback = default!) {
        var token = this.Input.GetValue(name, StringComparison.OrdinalIgnoreCase);
        if (token is null || token.Type == JTokenType.Null)
            return hasFallback
                ? fallback
                : throw new ArgumentException($"This script needs the argument '{name}' ({typeof(T).Name}), and the input has none. Pass it as input: {{ \"{name}\": ... }}.");
        try {
            if (typeof(T) == typeof(JToken)) return (T)(object)token;
            if (typeof(T) == typeof(JObject) && token is JObject jo) return (T)(object)jo;
            if (typeof(T) == typeof(JArray) && token is JArray ja) return (T)(object)ja;
            var raw = token.ToString(Newtonsoft.Json.Formatting.None);
#if NET8_0_OR_GREATER
            var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
            return JsonSerializer.Deserialize<T>(raw, options) is { } value
                ? value
                : throw new JsonException("it converts to null");
        } catch (Exception ex) when (ex is JsonException or Newtonsoft.Json.JsonException or FormatException or InvalidCastException or ArgumentException or OverflowException) {
#else
            return Newtonsoft.Json.JsonConvert.DeserializeObject<T>(raw) is { } value
                ? value
                : throw new Newtonsoft.Json.JsonException("it converts to null");
        } catch (Exception ex) when (ex is Newtonsoft.Json.JsonException or FormatException or InvalidCastException or ArgumentException or OverflowException) {
#endif
            throw new ArgumentException($"The argument '{name}' must be a {typeof(T).Name}; the input has {token.ToString(Newtonsoft.Json.Formatting.None)}. {ex.Message}");
        }
    }

    public string PodFile(string relativePath) => this.PodFolder is null
        ? throw new InvalidOperationException("this script runs outside a Pod; PodFile names a file of the Pod a declared entrypoint runs from.")
        : Pods.ScriptPodPreparationService.MemberFile(this.PodFolder, relativePath);

    public JToken? ResultData { get; private set; }

    public void SetResult(object? value) {
        if (this._resultSet)
            throw new InvalidOperationException("Result(...) may only be called once per execution.");

        try {
            JToken result;
            if (value is null) {
                result = JValue.CreateNull();
            } else if (value is JToken jt) {
                result = jt.DeepClone();
            } else {
#if NET8_0_OR_GREATER
                var serialized = JsonSerializer.Serialize(value, value.GetType(), new JsonSerializerOptions());
#else
                var serialized = Newtonsoft.Json.JsonConvert.SerializeObject(value);
#endif
                result = JToken.Parse(serialized);
            }
            if (result.ToString(Newtonsoft.Json.Formatting.None).Length > MaxResultCharacters)
                throw new InvalidOperationException(
                    "Result(...) exceeds the 1 MiB limit. Write large data with Artifacts instead."
                );
            this.ResultData = result;
        } catch (Exception ex) {
            throw new InvalidOperationException(
                $"Result(...) could not serialize the value to JSON: {ex.Message}. Pass a plain data object (anonymous type, dictionary, or DTO) without Revit API objects.",
                ex
            );
        }

        this._resultSet = true;
    }

    public void Notify(string message) {
        if (!string.IsNullOrWhiteSpace(message))
            this._notificationSink?.Invoke(message);
    }

    public void WriteLine(string message) =>
        this._outputWriter?.Invoke(message ?? string.Empty);
}
