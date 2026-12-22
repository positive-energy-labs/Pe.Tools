using Pe.Revit.Failures;
using Pe.Revit.Operations;
using Pe.Revit.Tasks;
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

    protected void Transact(string name, Action edit) {
        this.ThrowIfCancelled();
        using var transaction = DocumentSandbox.BeginCommit(this.doc ?? throw new InvalidOperationException("No script document."), name);
        var options = transaction.Transaction.GetFailureHandlingOptions();
        _ = options.SetFailuresPreprocessor(new DelegatingFailuresPreprocessor(accessor => {
            this.Context.ObserveFailures?.Invoke(accessor);
            return PeToolsFailureHandling.RejectErrors(accessor, this.Context.TransactionMessages);
        }));
        _ = options.SetClearAfterRollback(true);
        _ = options.SetForcedModalHandling(false);
        transaction.Transaction.SetFailureHandlingOptions(options);
        edit();
        this.ThrowIfCancelled();
        transaction.Complete();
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
