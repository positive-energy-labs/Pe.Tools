using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using Pe.Revit.Scripting.Storage;

namespace Pe.Revit.Scripting.Context;

public abstract class PeScriptContainer {
    public RevitScriptContext Context { get; internal set; } = null!;

    protected UIApplication app => this.Context.App;
    protected UIDocument? uidoc => this.Context.UiDocument;
    protected Document? doc => this.Context.Document;
    protected IReadOnlyList<ElementId> selection => this.Context.Selection;
    protected string revitVersion => this.Context.RevitVersion;
    protected ScriptArtifactWriter Artifacts => this.Context.Artifacts;

    protected JObject Input => this.Context.Input;

    protected T Arg<T>(string name) => this.Context.Arg<T>(name);

    protected T Arg<T>(string name, T fallback) => this.Context.Arg(name, true, fallback);

    protected string PodFile(string relativePath) => this.Context.PodFile(relativePath);

    protected CancellationToken ct => this.Context.CancellationToken;

    protected void ThrowIfCancelled() => this.Context.CancellationToken.ThrowIfCancellationRequested();

    protected void Result(object? value) => this.Context.SetResult(value);

    protected void Notify(string message) => this.Context.Notify(message);

    protected void WriteLine(string message) => this.Context.WriteLine(message);

    public abstract void Execute();
}
