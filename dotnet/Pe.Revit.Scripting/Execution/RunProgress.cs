using Newtonsoft.Json;
using Pe.Revit.Scripting.Pods;
using Pe.Shared.Product;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Text;

namespace Pe.Revit.Scripting.Execution;

internal sealed class RunProgress : IDisposable {
    private sealed record Update(string text, long at);
    private readonly string _path;
    private readonly System.Threading.Timer _timer;
    private readonly object _gate = new();
    private Update? _latest;
    private bool _disposed;

    public RunProgress(string id) {
        var key = ScriptPodPreparationService.Sha256(Encoding.UTF8.GetBytes(id));
        this._path = Path.Combine(ProductRuntimeLayout.Current.State.PodlessRunsPath, $"progress-{key}.json");
        this._timer = new System.Threading.Timer(this.Flush, null, 250, 250);
    }

    public void Notify(string text) =>
        Interlocked.Exchange(ref this._latest, new Update(text.Length > 1024 ? text.Substring(0, 1024) : text, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));

    private void Flush(object? state) {
        lock (this._gate) {
            if (this._disposed || Interlocked.Exchange(ref this._latest, null) is not { } latest) return;
            try {
                StoredFile.WriteAtomic(this._path, Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(latest)), overwrite: true);
            } catch (Exception ex) {
                Interlocked.CompareExchange(ref this._latest, latest, null);
                Log.Debug(ex, "Could not publish script progress");
            }
        }
    }

    public void Dispose() {
        this._timer.Dispose();
        lock (this._gate) {
            this._disposed = true;
            try { File.Delete(this._path); }
            catch (Exception ex) { Log.Debug(ex, "Could not remove script progress"); }
        }
    }
}
