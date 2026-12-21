using Pe.Shared.HostContracts.Scripting;

namespace Pe.Shared.Scripting.Execution;

public enum ScriptSaveKind {
    Save,
    SaveAsNewPath,
    SaveAsOverExisting,
    Synchronize
}

public sealed class ScriptRunScope : IDisposable {
    private readonly List<(ScriptSaveKind Kind, string Title, string? DocumentKey)> _held = [];
    private readonly ScriptRunScope? _outer;
    private readonly ScriptCaller _caller;
    private readonly ScriptHoldOrigin? _origin;
    private bool _disposed;

    private ScriptRunScope(ScriptCaller caller, ScriptHoldOrigin? origin) {
        this._caller = caller;
        this._origin = origin;
        this._outer = Current;
        Current = this;
    }

    public static ScriptRunScope? Current { get; private set; }

    public static ScriptRunScope Enter(ScriptCaller caller, ScriptHoldOrigin? origin = null) => new(caller, origin);

    public static bool Holds(ScriptSaveKind kind, bool isFamilyDocument) =>
        IsAgentRun && !isFamilyDocument && kind != ScriptSaveKind.SaveAsNewPath;

    public static bool IsAgentRun => Current is { _caller: not ScriptCaller.Person };

    public void RecordHeld(ScriptSaveKind kind, string title, string? documentKey = null) =>
        this._held.Add((kind, title, documentKey));

    public ScriptHoldDetails? HeldDetails => this._held.Count == 0
        ? null
        : new(this._origin, this._held.Select(held => new ScriptHeldDocument(
            held.Kind == ScriptSaveKind.Synchronize ? "synchronize" : "overwrite-or-discard",
            held.DocumentKey)).ToList());

    public string? Held => this._held.Count == 0
        ? null
        : "Held, not done: " + string.Join(" ", this._held.Distinct().Select(held =>
              held.Kind == ScriptSaveKind.Synchronize
                  ? $"Synchronizing with central is the person's act, and project document '{held.Title}' was not touched. The person presses Synchronize in Revit."
                  : $"Overwriting or discarding the model's state is the person's act, and project document '{held.Title}' was not touched. The person presses Save in Revit."))
          + " The person has not been asked and has not said no: carry on with the rest of the work and tell them this is waiting on them.";

    public void Dispose() {
        if (this._disposed)
            return;
        this._disposed = true;
        Current = this._outer;
    }
}
