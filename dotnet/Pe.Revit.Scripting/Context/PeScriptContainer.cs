using Pe.Revit.Failures;
using Pe.Revit.Operations;
using PeSdk.Public.Db;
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

    protected void WriteLine(object? value = null) => this.Context.WriteLine(value?.ToString() ?? "");

    protected void WriteLine(string format, object? first, params object?[] rest) => this.Context.WriteLine(string.Format(format, [first, .. rest]));

    protected void Transact(string name, Action edit) {
        this.ThrowIfCancelled();
        using var transaction = DocumentTx.Begin(this.doc ?? throw new InvalidOperationException("No script document."), name,
            (failures, failure) => {
                this.Context.ObserveFailure?.Invoke(failures, failure);
                return DocumentTx.RejectErrors(failures, failure);
            });
        edit();
        this.ThrowIfCancelled();
        _ = transaction.CommitOrThrow(this.Context.TransactionMessages);
    }

    protected void TransactGroup(string name, Action work) =>
        OperationMonitor.Group(this.doc ?? throw new InvalidOperationException("No script document."), name, () => {
            this.ThrowIfCancelled();
            work();
            this.ThrowIfCancelled();
            return true;
        });

    public abstract void Execute();
}
