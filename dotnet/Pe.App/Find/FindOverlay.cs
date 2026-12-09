using Autodesk.Revit.UI;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.App.Analytics;
using Pe.App.Host;
using Pe.App.Toolbar;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.WebView;
using Pe.Shared.HostContracts.Operations;
using Serilog;
using System.Net.Http;
using System.Windows.Threading;

namespace Pe.App.Find;

internal sealed class FindOverlay(ToolbarWebViews owner) : IDisposable {
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false });
    private FrameChild? _frame;
    private readonly CancellationTokenSource _lifetime = new();
    private HostedPage? _page;
    private Task? _warming;
    private DateTime _retryAfter;
    private ulong? _ready;
    private int _seq;
    private string? _openId;

    internal void Prewarm() {
        if (this._warming is { IsCompleted: false } || DateTime.UtcNow < this._retryAfter ||
            this._page is { Ready: true }) return;
        this._warming = owner.Dispatcher.InvokeAsync(this.WarmAsync, DispatcherPriority.Background).Task.Unwrap();
    }

    private async Task WarmAsync() {
        if (this._lifetime.IsCancellationRequested) return;
        var generation = HostRuntime.ConnectionGeneration;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(this._lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        try {
            var host = await CapabilityCatalogClient.ResolveHostAsync(timeout.Token);
            var route = new Uri(host, "/find");
            using var request = new HttpRequestMessage(HttpMethod.Get, route);
            request.Headers.Accept.ParseAdd("text/html");
            using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            // The verified Host names the frontend origin for source-linked development.
            if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location)
                route = new Uri(route, location);
            if (!route.IsLoopback || route.Scheme is not ("http" or "https") || route.AbsolutePath != "/find")
                throw new InvalidOperationException("The Host returned an invalid One Find destination.");
            this._frame ??= new(owner.MainWindowHandle);
            var core = await this._frame.PrewarmAsync(owner.Environment, this.ReturnToCanvas);
            timeout.Token.ThrowIfCancellationRequested();
            this._page?.Dispose();
            this._ready = null;
            this._page = new(core, uri => generation == HostRuntime.ConnectionGeneration && route.Equals(uri), this.OnMessage);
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
        if (this._page is not { Ready: true } page || this._frame is not { } frame ||
            this._ready != page.NavigationVersion) return false;
        var target = CapabilityTarget.Capture(app);
        this._openId = target.Fence?.OpenId;
        var canvas = frame.ClientSize;
        var width = Math.Min(canvas.Width, 640);
        var height = Math.Min(canvas.Height, 420);
        if (!frame.ShowCanvas(new((canvas.Width - width) / 2, Math.Min(canvas.Height / 6, canvas.Height - height), width, height)))
            return false;
        page.Core.PostWebMessageAsJson(FindShowMessage.Serialize(++this._seq, target.DocumentKey, target.Session, target.Fence));
        return true;
    }

    private void ReturnToCanvas() => this._frame?.HideCanvas(owner.Focus);

    private async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args) {
        if (this._page is not { } page) return;
        var version = page.NavigationVersion;
        var source = args.Source;
        bool Current() => this._page == page && page.IsCurrent(sender, source, version);
        if (!Current()) return;
        string? id = null;
        try {
            var message = JObject.Parse(args.WebMessageAsJson);
            var kind = (string?)message["kind"];
            if (kind == "pe.find.ready") {
                this._ready = version;
                return;
            }
            if (kind == "pe.focus-return") {
                this.ReturnToCanvas();
                return;
            }
            if (kind != "pe.op" || !page.Ready || this._ready != version || this._frame?.CanvasVisible != true) return;
            id = (string?)message["id"];
            if (id is null) return;
            var key = (string?)message["key"];
            if (!Guid.TryParseExact(id, "D", out var requestId) || key is null || !OpRegistry.TryGet(key, out var op)) {
                Reply("refused", "OperationUnavailable", "This request cannot run in One Find.");
                return;
            }
            var body = message["request"]?.ToString(Formatting.None) ?? "{}";
            var close = (bool?)message["closeOnAdmit"] ?? op.Definition.Effect != OpEffect.Read;
            var show = this._seq;
            var (frame, forward) = await ProductOpDispatcher.RunFindAsync(AppCore.ApiQueue, op, requestId, body,
                this._openId, Current, close ? this.ReturnToCanvas : null, this._lifetime.Token);
            if (close && this._seq == show && Current()) this.ReturnToCanvas();
            var verdict = (string)frame["verdict"]!;
            if (forward) RevitReceipts.Operation(requestId.ToString("D"), key, verdict);
            Reply(verdict, (string?)frame["code"], (string?)frame["detail"], frame["result"]);
        } catch (Exception error) {
            Log.Debug(error, "One Find message could not be completed");
            if (id is not null) Reply("failed", "OneFindFailed", "The One Find request could not be completed.");
        }

        void Reply(string verdict, string? code, string? detail, JToken? result = null) {
            if (!Current()) return;
            var reply = new JObject { ["kind"] = "pe.op.result", ["id"] = id, ["ok"] = verdict == "ok", ["verdict"] = verdict };
            if (result is not null) reply["result"] = result;
            if (code is not null) reply["error"] = new JObject { ["code"] = code, ["message"] = detail ?? code };
            page.Core.PostWebMessageAsJson(reply.ToString(Formatting.None));
        }
    }

    public void Dispose() {
        this._lifetime.Cancel();
        this._page?.Dispose();
        this._page = null;
        this._frame?.Dispose();
        this._lifetime.Dispose();
    }
}
