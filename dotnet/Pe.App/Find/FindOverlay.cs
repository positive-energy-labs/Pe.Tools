using Autodesk.Revit.UI;
using Microsoft.Web.WebView2.Core;
using Pe.App.Analytics;
using Pe.App.Host;
using Pe.App.Shell;
using Pe.App.Toolbar;
using Pe.Revit.WebView;
using Pe.Shared.HostContracts.Run;
using Serilog;
using System.Net.Http;
using System.Text.Json.Nodes;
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
        var generation = PeAppShell.ConnectionGeneration;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(this._lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        try {
            var host = await CapabilityCatalogClient.ResolveHostAsync(timeout.Token);
            var route = new Uri(host, "/find");
            using var request = new HttpRequestMessage(HttpMethod.Get, route);
            request.Headers.Accept.ParseAdd("text/html");
            using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location)
                route = new Uri(route, location);
            if (!route.IsLoopback || route.Scheme is not ("http" or "https") || route.AbsolutePath != "/find")
                throw new InvalidOperationException("The Host returned an invalid One Find destination.");
            this._frame ??= new(owner.MainWindowHandle);
            var core = await this._frame.PrewarmAsync(owner.Environment, this.ReturnToCanvas);
            timeout.Token.ThrowIfCancellationRequested();
            this._page?.Dispose();
            this._ready = null;
            this._page = new(core, uri => generation == PeAppShell.ConnectionGeneration && route.Equals(uri), this.OnMessage);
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
            if (JsonNode.Parse(args.WebMessageAsJson) is not JsonObject message) return;
            var kind = message["kind"]?.GetValue<string>();
            if (kind == "pe.find.ready") {
                this._ready = version;
                return;
            }
            if (kind == "pe.focus-return") {
                this.ReturnToCanvas();
                return;
            }
            if (kind == FindUiMessageParser.MessageKind) {
                if (!page.Ready || this._ready != version || this._frame?.CanvasVisible != true) return;
                id = message["id"]?.GetValue<string>();
                if (id is null) return;
                await this.HandleFindUiMessageAsync(args.WebMessageAsJson, id, page, Current);
                return;
            }
            if (kind != "pe.op" || !page.Ready || this._ready != version || this._frame?.CanvasVisible != true) return;
            id = message["id"]?.GetValue<string>();
            if (id is null) return;
            var key = message["key"]?.GetValue<string>();
            if (!Guid.TryParseExact(id, "D", out var requestId) || key is null
                || !PeAppShell.FindLookupSlot.TryInvoke(lookup => lookup(key), out var lookupResult)
                || lookupResult is not { Found: true }) {
                Reply("refused", "OperationUnavailable", "This request cannot run in One Find.");
                return;
            }
            var body = message["request"]?.ToJsonString() ?? "{}";
            var close = message["closeOnAdmit"]?.GetValue<bool>() ?? lookupResult.CloseOnAdmit;
            var show = this._seq;
            if (!PeAppShell.FindInvokeSlot.TryInvoke(
                    handler => handler(key, requestId, body, this._openId, Current, close ? this.ReturnToCanvas : null, this._lifetime.Token),
                    out var invokeTask) || invokeTask is null) {
                Reply("refused", "OperationUnavailable", "This request cannot run in One Find.");
                return;
            }
            var reply = await invokeTask;
            if (close && this._seq == show && Current()) this.ReturnToCanvas();
            if (reply.Forward) RevitReceipts.Operation(requestId.ToString("D"), key, reply.Verdict);
            Reply(reply.Verdict, reply.Code, reply.Detail, reply.ResultJson);
        } catch (Exception error) {
            Log.Debug(error, "One Find message could not be completed");
            if (id is not null) Reply("failed", "OneFindFailed", "The One Find request could not be completed.");
        }

        void Reply(string verdict, string? code, string? detail, string? resultJson = null) {
            if (!Current()) return;
            var reply = new JsonObject {
                ["kind"] = "pe.op.result",
                ["id"] = id,
                ["ok"] = verdict == "ok",
                ["verdict"] = verdict
            };
            if (resultJson is not null) reply["result"] = JsonNode.Parse(resultJson);
            if (code is not null) {
                reply["error"] = new JsonObject {
                    ["code"] = code,
                    ["message"] = detail ?? code
                };
            }
            page.Core.PostWebMessageAsJson(reply.ToJsonString());
        }
    }

    private async Task HandleFindUiMessageAsync(string rawJson, string id, HostedPage page, Func<bool> current) {
        void ReplyUi(FindUiReply reply) {
            if (!current()) return;
            var obj = new JsonObject {
                ["kind"] = FindUiMessageParser.ResultKind,
                ["id"] = id,
                ["ok"] = reply.Ok,
                ["verdict"] = reply.Verdict
            };
            if (reply.ResultJson is not null) obj["result"] = JsonNode.Parse(reply.ResultJson);
            if (reply.Code is not null) {
                obj["error"] = new JsonObject {
                    ["code"] = reply.Code,
                    ["message"] = reply.Detail ?? reply.Code
                };
            }
            page.Core.PostWebMessageAsJson(obj.ToJsonString());
        }

        var (request, refusal) = FindUiMessageParser.Parse(rawJson, this._openId);
        if (refusal is not null || request is null) {
            ReplyUi(refusal ?? FindUiReply.Refused("InvalidRequest", "Invalid One Find UI request."));
            return;
        }
        if (request.Action == FindUiActionKind.FocusReturn) {
            this.ReturnToCanvas();
            ReplyUi(FindUiReply.Succeeded());
            return;
        }

        var show = this._seq;
        if (!PeAppShell.FindUiPortSlot.TryInvoke(
                handler => handler(request, current, request.CloseOnAdmit ? this.ReturnToCanvas : null, this._lifetime.Token),
                out var invokeTask) || invokeTask is null) {
            ReplyUi(FindUiReply.Refused("OperationUnavailable", "The One Find native UI port is unavailable."));
            return;
        }

        var reply = await invokeTask;
        if (request.CloseOnAdmit && this._seq == show && current()) this.ReturnToCanvas();
        ReplyUi(reply);
    }

    public void Dispose() {
        this._lifetime.Cancel();
        this._page?.Dispose();
        this._page = null;
        this._frame?.Dispose();
        this._lifetime.Dispose();
    }
}
