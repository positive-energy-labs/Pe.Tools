using Autodesk.Revit.UI;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Analytics;
using Pe.App.Host;
using Pe.App.Toolbar;
using Pe.Revit.Global.Services.Document;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Tasks;
using Pe.Revit.WebView;
using Pe.Shared.HostContracts.Operations;
using Serilog;
using System.Net.Http;
using System.Windows.Threading;

namespace Pe.App.Find;

internal sealed class FindOverlay(ToolbarWebViews owner) : IDisposable {
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false });
    private readonly FrameChild _frame = new(owner.MainWindowHandle);
    private readonly CancellationTokenSource _lifetime = new();
    private HostedPage? _page;
    private Task? _warming;
    private DateTime _retryAfter;
    private int _generation;
    private ulong? _ready;
    private int _seq;
    private string? _openId;

    internal void Prewarm() {
        if (this._warming is { IsCompleted: false } || DateTime.UtcNow < this._retryAfter ||
            this._page is { Ready: true } && this._generation == HostRuntime.ConnectionGeneration) return;
        this._warming = owner.Dispatcher.InvokeAsync(this.WarmAsync, DispatcherPriority.Background).Task.Unwrap();
    }

    private async Task WarmAsync() {
        var generation = HostRuntime.ConnectionGeneration;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(this._lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        try {
            var host = await CapabilityCatalogClient.ResolveHostAsync(timeout.Token);
            var route = new Uri(host, "/find");
            using var response = await Http.GetAsync(route, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            // The verified Host names the frontend origin for source-linked development.
            if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location)
                route = new Uri(route, location);
            if (!route.IsLoopback || route.Scheme is not ("http" or "https") || route.AbsolutePath != "/find")
                throw new InvalidOperationException("The Host returned an invalid One Find destination.");
            var core = await this._frame.PrewarmAsync(owner.Environment, this.Dismiss);
            timeout.Token.ThrowIfCancellationRequested();
            this._page?.Dispose();
            core.WebMessageReceived -= this.OnMessage;
            this._ready = null;
            this._generation = generation;
            this._page = new(core, uri => generation == HostRuntime.ConnectionGeneration && route.Equals(uri));
            core.WebMessageReceived += this.OnMessage;
            this.FollowRevitTheme();
            core.Navigate(route.AbsoluteUri);
        } catch (Exception error) {
            Log.Debug(error, "Could not prewarm One Find");
        } finally {
            this._retryAfter = DateTime.UtcNow.AddSeconds(5);
        }
    }

    internal void FollowRevitTheme() => this._page?.SetTheme(ToolbarWebViews.RevitColorScheme);

    internal bool Show(UIApplication app) {
        if (this._page is not { Ready: true } page || this._generation != HostRuntime.ConnectionGeneration ||
            this._ready != page.NavigationVersion || !this._frame.ShowCanvas()) return false;
        var tracked = app.ActiveUIDocument is { } ui ? DocumentTrackerAccessor.Current?.Find(ui.Document) : null;
        this._openId = tracked?.OpenId;
        page.Core.PostWebMessageAsJson(JsonConvert.SerializeObject(
            new { kind = "pe.find.show", seq = ++this._seq, docKey = tracked?.Key.Value }));
        return true;
    }

    private void Dismiss() => this._frame.HideCanvas(owner.Focus);

    private async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        if (this._page is not { } page || this._generation != HostRuntime.ConnectionGeneration) return;
        var version = page.NavigationVersion;
        if (!page.IsCurrent(sender, args.Source, version)) return;
        var generation = this._generation;
        string? id = null;
        try {
            var message = JObject.Parse(args.WebMessageAsJson);
            switch ((string?)message["kind"]) {
                case "pe.find.ready":
                    this._ready = version;
                    return;
                case "pe.focus-return":
                    this.Dismiss();
                    return;
                case "pe.op" when page.Ready && this._ready == version && this._frame.CanvasVisible:
                    break;
                default:
                    return;
            }
            if ((string?)message["id"] is not { } requestId) return;
            id = requestId;
            var key = (string?)message["key"];
            if (!Guid.TryParseExact(id, "D", out _) || key is null || !OpRegistry.TryGet(key, out var op) ||
                !ProductOpDispatcher.AllowsFind(op.Definition.Effect)) {
                Reply("refused", "OperationUnavailable", "This request cannot run in One Find.");
                return;
            }
            var body = message["request"]?.ToString(Formatting.None) ?? "{}";
            var openId = this._openId;
            var pending = AppCore.ApiQueue.RunForResult(context =>
                page == this._page && page.NavigationVersion == version && generation == HostRuntime.ConnectionGeneration
                    ? ProductOpDispatcher.RunFindAsync(op, context.Application!, id, body, openId, context.Cancellation)
                    : Task.FromResult((new JObject { ["verdict"] = "refused", ["code"] = "StalePage" }, false)),
                new RevitRunOptions { RequestId = id, Label = key }, this._lifetime.Token);
            if (!pending.IsCompleted && ((bool?)message["closeOnAdmit"] ?? op.Definition.Effect != OpEffect.Read))
                this.Dismiss();
            var queued = await pending;
            if (!queued.Ok) {
                Reply("refused", queued.Outcome.ToString(), queued.Detail);
                return;
            }
            var (frame, forward) = await queued.GetValueOrThrow();
            var verdict = (string)frame["verdict"]!;
            if (forward) RevitReceipts.Operation(id, key, verdict);
            Reply(verdict, (string?)frame["code"], (string?)frame["detail"], frame["result"]);
        } catch (Exception error) {
            Log.Debug(error, "One Find message could not be completed");
            if (id is not null) Reply("failed", "OneFindFailed", "The One Find request could not be completed.");
        }

        void Reply(string verdict, string? code, string? detail, JToken? result = null) {
            if (page != this._page || generation != HostRuntime.ConnectionGeneration ||
                !page.IsCurrent(sender, args.Source, version)) return;
            var reply = new JObject { ["kind"] = "pe.op.result", ["id"] = id, ["ok"] = verdict == "ok", ["verdict"] = verdict };
            if (result is not null) reply["result"] = result;
            if (code is not null) reply["error"] = new JObject { ["code"] = code, ["message"] = detail ?? code };
            page.Core.PostWebMessageAsJson(reply.ToString(Formatting.None));
        }
    }

    public void Dispose() {
        this._lifetime.Cancel();
        if (this._page is { } page) {
            page.Core.WebMessageReceived -= this.OnMessage;
            page.Dispose();
            this._page = null;
        }
        this._frame.Dispose();
        this._lifetime.Dispose();
    }
}
