using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using Pe.Revit.Json;
using Pe.Revit.Scripting.Storage;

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
    private readonly Action<string>? _notificationSink = notificationSink;
    private readonly Action<string>? _outputWriter = outputWriter;
    private readonly ScriptResult _result = new();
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
            return CollectibleJson.Deserialize<T>(raw) is { } value
                ? value
                : throw new Newtonsoft.Json.JsonException("it converts to null");
        } catch (Exception ex) when (CollectibleJson.IsJsonException(ex) || ex is FormatException or InvalidCastException or ArgumentException or OverflowException) {
            throw new ArgumentException($"The argument '{name}' must be a {typeof(T).Name}; the input has {token.ToString(Newtonsoft.Json.Formatting.None)}. {ex.Message}");
        }
    }

    public string PodFile(string relativePath) => this.PodFolder is null
        ? throw new InvalidOperationException("this script runs outside a Pod; PodFile names a file of the Pod a declared entrypoint runs from.")
        : Pods.ScriptPodPreparationService.MemberFile(this.PodFolder, relativePath);

    public JToken? ResultData => this._result.Data;

    public void SetResult(object? value) => this._result.Set(value);

    public void Notify(string message) {
        if (!string.IsNullOrWhiteSpace(message))
            this._notificationSink?.Invoke(message);
    }

    public void WriteLine(string message) =>
        this._outputWriter?.Invoke(message ?? string.Empty);
}
