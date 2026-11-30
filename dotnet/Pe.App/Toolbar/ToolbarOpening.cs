namespace Pe.App.Toolbar;

internal sealed class ToolbarOpening : IDisposable {
    private readonly CancellationTokenSource _stop = new();
    private bool _working;
    private bool _reading;
    private long _nextRead;

    internal ToolbarOpening() => this.Token = this._stop.Token;

    internal CancellationToken Token { get; }
    internal bool CanAct => !this.Token.IsCancellationRequested && !this._working;
    internal int Revision { get; private set; }

    internal bool TryBeginRead(long now) {
        if (!this.CanAct || this._reading || now < this._nextRead) return false;
        this._reading = true;
        return true;
    }

    internal bool CanRender(int revision) => this.CanAct && revision == this.Revision;

    internal void CompleteRead(long now) {
        this._reading = false;
        this._nextRead = now + 5000;
    }

    internal bool TryBeginAction() {
        if (!this.CanAct) return false;
        this._working = true;
        this.Revision++;
        return true;
    }

    internal void CompleteAction() {
        this._working = false;
        this._nextRead = 0;
    }

    public void Dispose() {
        this._stop.Cancel();
        this._stop.Dispose();
    }
}
