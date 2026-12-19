using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Pe.Shared.Product;

namespace Pe.Host.Tray;

internal sealed class TrayContext : ApplicationContext {
    private const string TokenHeader = "x-pe-service-token";
    private readonly TrayLaunch _launch;
    private ServiceRecord _service;
    private readonly Process _parent;
    private readonly TrayWindow _window = new();
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    private readonly ContextMenuStrip _menu = new();
    private readonly NotifyIcon _icon;
    private readonly ActivityRecorder? _activity;
    private readonly HttpClient _http = new(new HttpClientHandler { AllowAutoRedirect = false }) {
        Timeout = TimeSpan.FromSeconds(2)
    };
    private readonly System.Windows.Forms.Timer _health = new() { Interval = 3_000 };
    private readonly CancellationTokenSource _stop = new();
    private bool _ready;
    private bool _webFailed;
    private Panel? _fallbackPanel;
    private bool _rendererReady;
    private bool _rendererObservationWritten;
    private bool _hasPage;
    private bool _navigating;
    private bool _checking;
    private bool _retired;
    private volatile bool _closing;
    /** The person asked the host to stop: its exit is a quit, not an update to come back from. */
    private volatile bool _quitRequested;
    private bool _connected;
    private string? _showRequest;
    private string? _pendingPath;
    private bool _recordDev;
    private readonly ToolStripMenuItem _openWindow = new("Installation unavailable") { Enabled = false };
    private readonly NoticeWindow _noticeWindow = new();
    private readonly WebView2 _noticeWeb = new() { Dock = DockStyle.Fill };
    private bool _noticeHasPage;
    private bool _noticeNavigating;

    public TrayContext(TrayLaunch launch, ServiceRecord service, Process parent) {
        _launch = launch;
        _service = service;
        _parent = parent;
        // No route asked for: a predecessor tray that went away with its host left where the person was.
        var resumed = TrayResume.Take(ResumePath, DateTimeOffset.UtcNow, launch.RecoveryRequestId);
        _pendingPath = (launch.Route ?? resumed) is { } route ? TrayPath(route) : null;
        _window.Controls.Add(_web);
        _noticeWindow.Controls.Add(_noticeWeb);
        _ = _noticeWindow.Handle;
        _ = _window.Handle;
        var favicon = launch.IsDev ? Path.Combine(launch.SourceRoot!, "ts", "apps", "web", "public", "favicon-dev.ico")
            : Path.Combine(AppContext.BaseDirectory, "..", "web", "client", "favicon.ico");
        _icon = new NotifyIcon {
            Icon = File.Exists(favicon) ? new Icon(favicon) : (Icon)SystemIcons.Application.Clone(),
            Text = $"Pe.Tools {service.Version}", ContextMenuStrip = _menu, Visible = true
        };
        if (launch.IsDev) { _window.Text = "Pe.Tools Dev · " + Path.GetFileName(launch.SourceRoot); _window.Icon = _icon.Icon; }
        _openWindow.Click += (_, _) => OpenWindow(install: true);
        _menu.Items.Add(_openWindow);
        _menu.Items.Add("Rehome", null, (_, _) => {
            _window.Rehome();
            _window.WindowState = FormWindowState.Normal;
            _window.Show();
            _window.Activate();
        });
        _menu.Opening += async (_, _) => await RefreshPwaMenuAsync();
        if (!launch.IsDev) _activity = new ActivityRecorder(_menu, _icon, _stop.Token);
        _menu.Items.Add("Quit host", null, async (_, _) => await QuitHostAsync());
        _icon.MouseClick += (_, e) => {
            if (e.Button != MouseButtons.Left) return;
            if (!_ready && !_webFailed) { _menu.Show(Cursor.Position); return; }
            if (_window.Visible && _window.WindowState != FormWindowState.Minimized) { _window.Hide(); return; }
            RequestShow(null);
        };
        _window.FormClosing += (_, e) => {
            if (_closing || e.CloseReason != CloseReason.UserClosing) return;
            e.Cancel = true;
            _window.Hide();
        };
        _window.TaskbarRestarted += (_, _) => { _icon.Visible = false; _icon.Visible = true; };
        _window.SetPinned(TrayPin.Load(PinPath));
        _window.PinChanged += (_, _) => { TrayPin.Save(PinPath, _window.TopMost); PostPanelState(); };
        _health.Tick += async (_, _) => await CheckHealthAsync();
        _health.Start();
        if (_launch.ShowOnStart || resumed is not null) RequestShow(null);
        _window.BeginInvoke(async () => await InitializeWebAsync());
        _ = Task.Run(WatchParentAsync);
        _ = Task.Run(WatchDisposalAsync);
    }

    /** Under the product's one machine-local root, which `PE_TOOLS_PRODUCT_HOME` moves. */
    internal static string WebViewProfileRoot => Path.Combine(ProductRuntimeLayout.Current.RootPath, "tray-webview");

    private void SetStatus(string text) => _icon.Text = text + _activity?.Status;

    private async Task WatchParentAsync() {
        try {
            await _parent.WaitForExitAsync(_stop.Token);
            // The installed parent is the Node server from the service receipt. Its launcher can
            // disappear independently, so wait on the server handle before disposing the tray.
            ExitOnUiThread(remember: true);
        } catch (OperationCanceledException) { }
    }

    private string PinPath => Path.Combine(ProductRuntimeLayout.Current.RootPath, $"tray-pin-{_launch.ProfileKey}.json");

    private string ResumePath => Path.Combine(ProductRuntimeLayout.Current.RootPath, $"tray-resume-{_launch.ProfileKey}.json");

    private string CacheStampPath => Path.Combine(ProductRuntimeLayout.Current.RootPath, $"tray-cache-version-{_launch.ProfileKey}.json");

    private void RememberWhereTheWindowWas(Guid? updateRequestId) {
        if (_quitRequested || !_ready || !_window.Visible || _window.WindowState == FormWindowState.Minimized
            || _web.Source is not { } source || !IsViewUrl(source.AbsoluteUri)) return;
        TrayResume.Save(ResumePath, TrayResume.RouteOf(source), DateTimeOffset.UtcNow, updateRequestId);
    }

    private static string TrayPath(string route) {
        var parts = route.Split('#', 2);
        return parts[0] + (parts[0].Contains('?') ? "&" : "?") + "shell=tray"
            + (parts.Length == 2 ? "#" + parts[1] : "");
    }

    public void RequestShow(string? route) {
        if (_closing) return;
        _window.BeginInvoke(() => {
            if (_closing || !IsOriginalService()) return;
            if (route is not null) {
                _pendingPath = TrayPath(route);
                _hasPage = false;
                if (_ready && _connected) _web.CoreWebView2.Navigate(_service.ViewOrigin + _pendingPath);
            }
            _window.PositionAboveTaskbar();
            _window.WindowState = FormWindowState.Normal;
            _window.Show();
            _window.Activate();
        });
    }

    private void HideCard() {
        _noticeWindow.Hide();
        if (_noticeWeb.CoreWebView2 is not null)
            PostNoticeMessage(new { type = "notice", notice = (object?)null });
    }

    private void PostNativeMessage<T>(T message) {
        if (_closing || !_ready) return;
        try { _web.CoreWebView2.PostWebMessageAsJson(NativeAdapterContract.SerializeNative(message)); }
        catch (Exception error) when (error is InvalidOperationException or COMException) { }
    }

    private void PostNoticeMessage<T>(T message) {
        if (_closing || _noticeWeb.CoreWebView2 is null) return;
        try { _noticeWeb.CoreWebView2.PostWebMessageAsJson(NativeAdapterContract.SerializeNative(message)); }
        catch (Exception error) when (error is InvalidOperationException or COMException) { }
    }

    /** The card's side of the page protocol: its height, done, and expand to the panel. */
    private bool TryNoticeMessage(JsonElement payload) {
        if (!NativeAdapterContract.Accepts("renderer", payload)) return false;
        var type = payload.GetProperty("type");
        switch (type.GetString()) {
            case "notice-card":
                var css = (int)payload.GetProperty("height").GetDouble();
                _noticeWindow.PositionCard(css);
                _noticeWindow.Show();
                return true;
            case "notice-hide":
                HideCard();
                return true;
            case "notice-panel":
                HideCard();
                var route = payload.TryGetProperty("url", out var destination) ? destination.GetString() : null;
                if (route is null || TrayLaunch.IsCanonicalRoute(route)) RequestShow(route);
                return true;
            default:
                return false;
        }
    }

    private async Task WatchDisposalAsync() {
        // Host disposal closes stdin; parent death is independently watched even if that pipe is wedged.
        try {
            string? command;
            while ((command = await Console.In.ReadLineAsync(_stop.Token)) is not null
                   && command.StartsWith("revit ", StringComparison.Ordinal)) {
                if (command.Split(' ') is [_, var pidText, var startText]
                    && int.TryParse(pidText, out var pid) && pid > 0
                    && long.TryParse(startText, out var start) && start > 0)
                    _ = RevitProcessWatch.ReportAsync(pid, start, _stop.Token);
            }
            Guid? requestId = command is not null && command.StartsWith("update ", StringComparison.Ordinal)
                && Guid.TryParseExact(command[7..], "D", out var request) ? request : null;
            ExitOnUiThread(remember: requestId is not null, updateRequestId: requestId);
        } catch (OperationCanceledException) { }
        catch (IOException) { ExitOnUiThread(); }
    }

    private void ExitOnUiThread(bool remember = false, Guid? updateRequestId = null) {
        try {
            if (!_closing) _window.BeginInvoke(() => {
                if (_closing) return;
                if (remember) RememberWhereTheWindowWas(updateRequestId);
                ExitThread();
            });
        } catch (InvalidOperationException) { }
    }

    private bool IsOriginalService() {
        if (_retired) return false;
        try {
            if (!_parent.HasExited) {
                var current = _launch.ReadService();
                if (_launch.IsDev) {
                    if (current != _service) {
                        if (_ready && _web.Source is { } source && IsViewUrl(source.AbsoluteUri))
                            _pendingPath = source.PathAndQuery;
                        _service = current; _hasPage = false; _rendererReady = false;
                        _noticeHasPage = false; HideCard();
                    }
                    return true;
                }
                if (current == _service) return true;
            }
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException
                                       or System.Text.Json.JsonException or FormatException
                                       or InvalidOperationException or KeyNotFoundException or ArgumentException
                                       or System.ComponentModel.Win32Exception) { }
        // Never rediscover or adopt a successor, even when it reuses the same loopback port.
        _retired = !_launch.IsDev;
        return false;
    }

    private async Task InitializeWebAsync() {
        var stage = "runtime discovery";
        try {
            var browserFolder = WebViewRuntimeResolver.ResolveBrowserExecutableFolder();
            stage = "environment creation";
            var profile = WebViewProfileRoot;
            if (_launch.IsDev) profile = Path.Combine(profile, _launch.ProfileKey);
            var environment = await CoreWebView2Environment.CreateAsync(browserExecutableFolder: browserFolder, userDataFolder: profile);
            if (_closing) return;
            stage = "panel controller";
            await _web.EnsureCoreWebView2Async(environment);
            if (_closing) return;
            stage = "panel configuration";
            var core = _web.CoreWebView2;
            if (!_launch.IsDev && TrayCacheStamp.ShouldClear(CacheStampPath, _service.Version, _launch.RecoveryRequestId)) {
                try {
                    await core.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache);
                    TrayCacheStamp.Save(CacheStampPath, _service.Version);
                } catch (Exception error) when (error is COMException or InvalidOperationException or NotImplementedException) { }
            }
            if (_closing) return;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.Settings.IsNonClientRegionSupportEnabled = true;
            _window.ConfigureFrame(_web);
            BindBrowserRequests(core);
            core.NavigationStarting += (_, e) => {
                if (!IsOriginalService()) { e.Cancel = true; return; }
                if (!IsViewUrl(e.Uri)) { e.Cancel = true; OpenExternalUrl(e.Uri, e.IsUserInitiated); }
                else if (ShouldRelayNavigation(_rendererReady, e.Uri, _web.Source?.AbsoluteUri)) { e.Cancel = true; RelayNavigation(e.Uri); }
                else { _rendererReady = false; _navigating = true; }
            };
            core.NewWindowRequested += (_, e) => {
                e.Handled = true;
                if (!IsOriginalService() || !e.IsUserInitiated) return;
                if (IsViewUrl(e.Uri)) {
                    if (_rendererReady) RelayNavigation(e.Uri);
                    else OpenWindow(e.Uri);
                }
                else OpenExternalUrl(e.Uri, true);
            };
            core.WebMessageReceived += (_, e) => {
                if (!IsOriginalService() || !IsViewUrl(e.Source)) return;
                try {
                    using var message = JsonDocument.Parse(e.TryGetWebMessageAsString());
                    var payload = message.RootElement;
                    if (!NativeAdapterContract.Accepts("renderer", payload)) return;
                    if (payload.ValueKind == JsonValueKind.Object
                        && payload.TryGetProperty("type", out var readyType) && readyType.ValueKind == JsonValueKind.String
                        && readyType.GetString() == "chrome-ready") {
                        _rendererReady = true;
                        if (_hasPage) RecordFirstRenderer("ready");
                        PostPanelState(); return;
                    }
                    if (payload.ValueKind == JsonValueKind.Object
                        && payload.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String
                        && type.GetString() == "open-window"
                        && payload.TryGetProperty("url", out var url) && url.ValueKind == JsonValueKind.String
                        && TryGetWindowUrl(url.GetString()!, _service.ViewOrigin, out var destination)) {
                        OpenWindow(destination);
                    }
                    else if (payload.GetProperty("type").GetString() == "panel-pin") _window.SetPinned(payload.GetProperty("pinned").GetBoolean());
                    else if (payload.GetProperty("type").GetString() == "panel-hide" && (!payload.GetProperty("unpinnedOnly").GetBoolean() || !_window.TopMost)) _window.Hide();
                } catch (Exception error) when (error is JsonException or InvalidOperationException or COMException) { }
            };
            core.NavigationCompleted += async (_, e) => {
                _navigating = false;
                if (!e.IsSuccess && e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled
                    && IsOriginalService() && _hasPage) return;
                _hasPage |= e.IsSuccess;
                _recordDev |= e.IsSuccess;
                if (e.IsSuccess) _pendingPath = null;
                if (!e.IsSuccess) _connected = false;
                if (e.IsSuccess) {
                    if (_rendererReady) RecordFirstRenderer("ready");
                    PostPanelState();
                }
                await ShowConnectionAsync();
                if (_launch.IsDev && e.IsSuccess) await RecordDevStateAsync();
            };
            _ready = true;
            stage = "notification WebView";
            await InitializeNoticeWebAsync(environment);
            stage = "initial health check";
            await CheckHealthAsync();
        } catch (Exception error) when (error is WebView2RuntimeNotFoundException or COMException
                                       or InvalidOperationException or IOException or UnauthorizedAccessException) {
            if (_closing) return;
            _ready = false;
            _webFailed = true;
            SetStatus("Pe.Tools: WebView2 unavailable");
            ShowWebFallback(stage, error);
            LogWebStartupFailure(stage, error);
            RecordFirstRenderer("failed", $"WebView2 startup failed at {stage} (HRESULT 0x{error.HResult:X8}).");
        }
    }

    private void ShowWebFallback(string stage, Exception error) {
        if (_closing || _fallbackPanel is not null) return;
        _web.Visible = false;
        var scale = Math.Max(1f, _window.DeviceDpi / 96f);
        int Px(int v) => (int)Math.Round(v * scale);

        var panel = new Panel {
            Dock = DockStyle.Fill,
            BackColor = Color.FromArgb(24, 24, 27),
            ForeColor = Color.FromArgb(244, 244, 245),
            Padding = new Padding(Px(24)),
        };
        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 4,
            BackColor = Color.Transparent,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

        var heading = new Label {
            Text = "Tray view unavailable",
            AutoSize = true,
            Font = new Font("Segoe UI", 13f, FontStyle.Bold),
            ForeColor = Color.FromArgb(244, 244, 245),
            Margin = new Padding(0, 0, 0, Px(10)),
        };
        var body = new Label {
            Text = "Microsoft Edge WebView2 could not start on this machine. The Pe.Tools host is still running — open it in Microsoft Edge instead.",
            AutoSize = true,
            MaximumSize = new Size(Px(460), 0),
            Font = new Font("Segoe UI", 9.5f),
            ForeColor = Color.FromArgb(212, 212, 216),
            Margin = new Padding(0, 0, 0, Px(10)),
        };
        var detail = new Label {
            Text = $"WebView2 startup failed at {stage} (HRESULT 0x{error.HResult:X8}).",
            AutoSize = true,
            MaximumSize = new Size(Px(460), 0),
            Font = new Font("Segoe UI", 8.5f),
            ForeColor = Color.FromArgb(161, 161, 170),
            Margin = new Padding(0, 0, 0, Px(18)),
        };
        var actions = new FlowLayoutPanel {
            AutoSize = true,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            BackColor = Color.Transparent,
            Margin = new Padding(0),
        };
        var openButton = new Button {
            Text = "Open in Edge",
            AutoSize = true,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(244, 244, 245),
            ForeColor = Color.FromArgb(24, 24, 27),
            Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            Padding = new Padding(Px(12), Px(6), Px(12), Px(6)),
            Margin = new Padding(0, 0, Px(10), 0),
            Cursor = Cursors.Hand,
        };
        openButton.FlatAppearance.BorderSize = 0;
        openButton.Click += (_, _) => {
            OpenWindow();
            _window.Hide();
        };
        var hideButton = new Button {
            Text = "Hide",
            AutoSize = true,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(39, 39, 42),
            ForeColor = Color.FromArgb(228, 228, 231),
            Font = new Font("Segoe UI", 9.5f),
            Padding = new Padding(Px(12), Px(6), Px(12), Px(6)),
            Margin = new Padding(0),
            Cursor = Cursors.Hand,
        };
        hideButton.FlatAppearance.BorderColor = Color.FromArgb(63, 63, 70);
        hideButton.Click += (_, _) => _window.Hide();

        actions.Controls.Add(openButton);
        actions.Controls.Add(hideButton);
        layout.Controls.Add(heading, 0, 0);
        layout.Controls.Add(body, 0, 1);
        layout.Controls.Add(detail, 0, 2);
        layout.Controls.Add(actions, 0, 3);
        panel.Controls.Add(layout);
        _fallbackPanel = panel;
        _window.Controls.Add(panel);
        panel.BringToFront();
    }

    // Both WebViews use the same browser session flow as Edge. Only the native
    // client may present a service credential, even on the installed origin.
    private void BindBrowserRequests(CoreWebView2 core) {
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) => {
            e.Request.Headers.RemoveHeader(TokenHeader);
            if (IsHostUrl(e.Request.Uri) && !IsOriginalService())
                e.Response = core.Environment.CreateWebResourceResponse(null, 503, "Parent service retired", "");
        };
    }

    private async Task InitializeNoticeWebAsync(CoreWebView2Environment environment) {
        await _noticeWeb.EnsureCoreWebView2Async(environment);
        if (_closing) return;
        var core = _noticeWeb.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsBuiltInErrorPageEnabled = false;
        _noticeWindow.ConfigureFrame(_noticeWeb);
        BindBrowserRequests(core);
        core.NavigationStarting += (_, e) => {
            if (!IsOriginalService() || e.Uri != NoticeUrl) { e.Cancel = true; return; }
            _noticeNavigating = true;

        };
        core.NewWindowRequested += (_, e) => {
            e.Handled = true;
            if (IsOriginalService() && e.IsUserInitiated) OpenExternalUrl(e.Uri, true);
        };
        core.WebMessageReceived += (_, e) => {
            if (!IsOriginalService() || e.Source != NoticeUrl) return;
            try {
                using var message = JsonDocument.Parse(e.TryGetWebMessageAsString());
                var payload = message.RootElement;
                if (!NativeAdapterContract.Accepts("renderer", payload)) return;
                if (TryNoticeMessage(payload)) return;
                if (payload.GetProperty("type").GetString() == "open-window"
                    && TryGetWindowUrl(payload.GetProperty("url").GetString()!, _service.ViewOrigin, out var destination)) {
                    HideCard();
                    OpenWindow(destination);
                }
            } catch (Exception error) when (error is JsonException or InvalidOperationException or COMException) { }
        };
        core.NavigationCompleted += (_, e) => { _noticeNavigating = false; _noticeHasPage = e.IsSuccess; };
    }

    private string NoticeUrl => _service.ViewOrigin + "/?shell=card";

    private static void LogWebStartupFailure(string stage, Exception error) {
        try {
            var directory = ProductRuntimeLayout.Current.Logs.RootPath;
            Directory.CreateDirectory(directory);
            File.AppendAllText(Path.Combine(directory, "tray.log.txt"),
                $"{DateTimeOffset.UtcNow:O} WebView2 startup failed at {stage} (HRESULT 0x{error.HResult:X8}){Environment.NewLine}{error}{Environment.NewLine}");
        } catch (Exception writeError) when (writeError is IOException or UnauthorizedAccessException) { }
    }

    private void RecordFirstRenderer(string status, string? detail = null) {
        if (_launch.IsDev || _rendererObservationWritten) return;
        var path = _launch.ServiceFile + "." + _service.InstanceId + ".renderer.json";
        var observation = new { instanceId = _service.InstanceId, status, detail,
            timestamp = Stopwatch.GetTimestamp().ToString(System.Globalization.CultureInfo.InvariantCulture) };
        _rendererObservationWritten = true;
        _ = Task.Run(async () => {
            var temp = path + "." + Environment.ProcessId + ".tmp";
            try {
                await File.WriteAllTextAsync(temp, JsonSerializer.Serialize(observation)).ConfigureAwait(false);
                File.Move(temp, path, overwrite: true);
            } catch (Exception) { }
            finally { try { File.Delete(temp); } catch (Exception) { } }
        });
    }

    private void PostPanelState() => PostNativeMessage(new { type = "panel-state", pinned = _window.TopMost });

    private void RelayNavigation(string value) {
        // The current renderer owns route policy; an intercepted load must not become a health retry.
        _pendingPath = null; _navigating = false; _hasPage = true;
        if (_closing || !IsOriginalService()
            || !TryGetNavigationRequest(_rendererReady, value, _service.ViewOrigin, out var destination)) return;
        PostNativeMessage(new {
            type = "navigation-request", url = destination
        });
    }

    internal static bool TryGetNavigationRequest(bool rendererReady, string value, string origin, out string destination) {
        destination = "";
        return rendererReady && TryGetWindowUrl(value, origin, out destination);
    }

    internal static bool ShouldRelayNavigation(bool rendererReady, string destination, string? currentUrl) =>
        rendererReady && !destination.Equals(currentUrl, StringComparison.Ordinal);

    private bool IsHostUrl(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && uri.GetLeftPart(UriPartial.Authority) == _service.Origin;
    private bool IsViewUrl(string value) => Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && uri.GetLeftPart(UriPartial.Authority) == _service.ViewOrigin;

    internal static bool TryGetExternalUrl(string value, bool userInitiated, out string destination) {
        destination = "";
        if (!userInitiated || value.Any(char.IsControl) || !Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https") || uri.UserInfo.Length != 0) return false;
        destination = uri.AbsoluteUri;
        return true;
    }

    private void OpenExternalUrl(string value, bool userInitiated) {
        if (_web.Source is not { } source || !IsViewUrl(source.AbsoluteUri)
            || !TryGetExternalUrl(value, userInitiated, out var destination)) return;
        try { Process.Start(new ProcessStartInfo(destination) { UseShellExecute = true })?.Dispose(); }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException) {
            SetStatus("Pe.Tools: browser link could not open");
        }
    }

    private async Task CheckHealthAsync() {
        if (_closing || _checking) return;
        var show = _launch.ReadShowRequest();
        if (show is not null && show != _showRequest && !_parent.HasExited) {
            _showRequest = show;
            _recordDev = true;
            RequestShow(null);
        }
        _checking = true;
        try {
            _connected = false;
            if (IsOriginalService()) {
                var service = _service;
                using var request = new HttpRequestMessage(HttpMethod.Get, _service.Origin + _service.Health);
                request.Headers.Add(TokenHeader, _service.Token);
                using var response = await _http.SendAsync(request, _stop.Token);
                _connected = response.IsSuccessStatusCode && IsOriginalService() && service == _service;
            }
        } catch (Exception error) when (error is HttpRequestException or OperationCanceledException) {
            _connected = false;
        } finally {
            _checking = false;
        }
        if (!_closing) {
            // The claim can precede HTTP route readiness. Retry only until the first page arrives.
            if (_ready && _connected && !_hasPage && !_navigating) {
                var path = _pendingPath ?? (_web.Source is { } source && IsViewUrl(source.AbsoluteUri)
                    ? source.PathAndQuery : "/?shell=tray");
                _web.CoreWebView2.Navigate(_service.ViewOrigin + path);
            }
            if (_ready && _connected && !_noticeHasPage && !_noticeNavigating)
                _noticeWeb.CoreWebView2.Navigate(NoticeUrl);
            _noticeWeb.Enabled = _connected;
            await ShowConnectionAsync();
            if (_launch.IsDev && _ready && _recordDev) { _recordDev = false; await RecordDevStateAsync(); }
        }
    }

    private async Task ShowConnectionAsync() {
        if (_closing || !_ready) return;
        SetStatus(_connected ? $"Pe.Tools {(_launch.IsDev ? "DEV" : _service.Version)}" : "Pe.Tools: disconnected");
        _web.Enabled = _connected;
        // Keep the host-rendered page in place; this shell only marks its transport as stale.
        try {
            await _web.ExecuteScriptAsync($$"""
                (() => {
                    let status = document.getElementById('pe-tray-disconnected');
                    if (!status) {
                        status = document.createElement('div');
                        status.id = 'pe-tray-disconnected';
                        status.setAttribute('role', 'status');
                        status.setAttribute('data-tone', 'alarm');
                        status.setAttribute('data-surface', 'artifact');
                        status.className = 't-value';
                        status.style.cssText = 'position:fixed;inset:0 0 auto;z-index:2147483647;padding:var(--gutter,8px);background:var(--pe-artifact);color:var(--pe-alarm)';
                        status.textContent = 'Disconnected — last page retained';
                        document.body.append(status);
                    }
                    status.hidden = {{(_connected ? "true" : "false")}};
                })()
                """);
        } catch (Exception error) when (error is InvalidOperationException or COMException) { }
    }

    private async Task RecordDevStateAsync() {
        try {
            var geometry = JsonSerializer.Deserialize<string>(await _web.ExecuteScriptAsync("JSON.stringify({href:location.href,title:document.title,shell:document.querySelector('nav[data-shell]')?.getAttribute('data-shell'),body:document.body.innerText.slice(0,500),readyState:document.readyState,overflow:document.documentElement.scrollWidth>innerWidth,devIcon:document.querySelector('link[rel~=icon]')?.href,overlay:!!navigator.windowControlsOverlay,overlayVisible:navigator.windowControlsOverlay?.visible,dpr:devicePixelRatio,width:innerWidth,height:innerHeight})"));
            var directory = Path.Combine(_launch.SourceRoot!, ".artifacts", "dev-tray");
            File.WriteAllText(Path.Combine(directory, "native.json"), JsonSerializer.Serialize(new {
                pid = Environment.ProcessId, parentPid = _launch.ParentPid, sourceRoot = _launch.SourceRoot,
                runtime = _web.CoreWebView2.Environment.BrowserVersionString, frontend = _service.ViewOrigin,
                backend = _service.Origin, instanceId = _service.InstanceId, connected = _connected,
                windowVisible = _window.Visible, profile = _launch.ProfileKey, geometry = JsonSerializer.Deserialize<JsonElement>(geometry!),
                pinned = _window.TopMost,
                when = DateTime.UtcNow
            }));
            if (_window.Visible) {
                using var bitmap = new Bitmap(_window.Width, _window.Height);
                using var graphics = Graphics.FromImage(bitmap);
                var dc = graphics.GetHdc();
                try { PrintWindow(_window.Handle, dc, 2); } finally { graphics.ReleaseHdc(dc); }
                bitmap.Save(Path.Combine(directory, "native-window.png"));
                graphics.CopyFromScreen(_window.Location, Point.Empty, _window.Size);
                bitmap.Save(Path.Combine(directory, "native-visible.png"));
            }
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or ExternalException
                                       or InvalidOperationException or ArgumentException or System.ComponentModel.Win32Exception) { }
    }

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr window, IntPtr deviceContext, uint flags);

    internal static bool TryGetWindowUrl(string value, string origin, out string destination) {
        destination = "";
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || uri.GetLeftPart(UriPartial.Authority) != origin || uri.UserInfo.Length != 0) return false;
        var query = uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries);
        var kept = new List<string>();
        foreach (var item in query) {
            var key = Uri.UnescapeDataString(item.Split('=', 2)[0]);
            if (key.Equals("shell", StringComparison.OrdinalIgnoreCase)) continue;
            if (key.Equals("token", StringComparison.OrdinalIgnoreCase)
                || key.Equals("serviceToken", StringComparison.OrdinalIgnoreCase)
                || key.Equals(TokenHeader, StringComparison.OrdinalIgnoreCase)) return false;
            kept.Add(item);
        }
        destination = uri.GetLeftPart(UriPartial.Path)
            + (kept.Count == 0 ? "" : "?" + string.Join('&', kept)) + uri.Fragment;
        return true;
    }

    private async Task<InstalledPwa?> FindPwaAsync() {
        if (!IsOriginalService()) throw new InvalidOperationException("Parent service unavailable");
        var service = _service;
        // The resolver uses its own token-free frontend client.
        var installed = await PwaLauncher.ResolveAsync(service.ViewOrigin, _stop.Token);
        if (!IsOriginalService() || service != _service) throw new InvalidOperationException("Parent service changed");
        return installed;
    }

    private async Task RefreshPwaMenuAsync() {
        _openWindow.Enabled = false;
        try { _openWindow.Text = await FindPwaAsync() is null ? "Install to taskbar" : "Open window"; _openWindow.Enabled = true; }
        catch (Exception error) when (error is IOException or HttpRequestException or JsonException or UnauthorizedAccessException
                                       or ArgumentException or OperationCanceledException or System.Security.SecurityException or InvalidOperationException) {
            _openWindow.Text = "Installation unavailable";
        }
    }

    private async void OpenWindow(string? destination = null, bool install = false) {
        if (!IsOriginalService()) return;
        var service = _service;
        destination ??= _service.ViewOrigin + "/";
        try {
            if (PwaLauncher.EdgeExecutable is not { } edge) { SetStatus("Pe.Tools: Edge unavailable"); return; }
            var installed = await FindPwaAsync();
            if (!IsOriginalService() || service != _service) return;
            _openWindow.Text = "Open window";
            var start = install && installed is null
                ? PwaLauncher.Install(edge, service.ViewOrigin, PwaLauncher.StandardProfileRoot)
                : PwaLauncher.Launch(edge, service.ViewOrigin, destination, installed, PwaLauncher.StandardProfileRoot);
            PwaLauncher.StartBreakaway(start);
        } catch (Exception error) when (error is System.ComponentModel.Win32Exception or IOException or HttpRequestException
                                       or JsonException or UnauthorizedAccessException or ArgumentException or OperationCanceledException
                                       or System.Security.SecurityException or InvalidOperationException) {
            if (!_closing) SetStatus("Pe.Tools: cannot open window");
        }
    }

    private async Task QuitHostAsync() {
        if (!IsOriginalService()) return;
        try {
            // Quitting cuts every turn in flight: ask first. A list the host will not give is not a reason to hold the quit.
            using var threads = new HttpRequestMessage(HttpMethod.Get, _service.Origin + "/pe/threads");
            threads.Headers.Add(TokenHeader, _service.Token);
            using var listed = await _http.SendAsync(threads, _stop.Token);
            var turns = listed.IsSuccessStatusCode ? TrayQuit.ActiveTurns(await listed.Content.ReadAsStringAsync(_stop.Token)) : 0;
            if (turns > 0 && MessageBox.Show(_window, TrayQuit.Question(turns), "Quit Pe.Tools host",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            _quitRequested = true;
            using var request = new HttpRequestMessage(HttpMethod.Post, _service.Origin + "/admin/shutdown");
            request.Headers.Add(TokenHeader, _service.Token);
            using var response = await _http.SendAsync(request, _stop.Token);
            if (!response.IsSuccessStatusCode) { _quitRequested = false; SetStatus("Pe.Tools: shutdown refused"); }
        } catch (Exception error) when (error is HttpRequestException or OperationCanceledException) {
            if (!_closing) SetStatus("Pe.Tools: shutdown unavailable");
        }
    }

    protected override void Dispose(bool disposing) {
        if (disposing && !_closing) {
            _closing = true;
            _activity?.Dispose();
            _stop.Cancel();
            _health.Dispose();
            _icon.Visible = false;
            var icon = _icon.Icon;
            _icon.Dispose();
            icon?.Dispose();
            _menu.Dispose();
            _noticeWindow.Dispose();
            _window.Dispose();
            _http.Dispose();
            _stop.Dispose();
        }
        base.Dispose(disposing);
    }

    protected override void ExitThreadCore() {
        Dispose();
        base.ExitThreadCore();
    }
}

internal sealed class TrayWindow : Form {
    private readonly uint _taskbarCreated = RegisterWindowMessage("TaskbarCreated");
    private readonly System.Windows.Forms.Timer _dismiss = new() { Interval = 100 };
    private bool _positioned;
    private WebView2? _view;
    public event EventHandler? TaskbarRestarted;
    public event EventHandler? PinChanged;

    public TrayWindow() {
        FormBorderStyle = FormBorderStyle.Sizable;
        ControlBox = MinimizeBox = MaximizeBox = false;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        Text = "Pe.Tools";
        Deactivate += (_, _) => _dismiss.Start();
        Activated += (_, _) => _dismiss.Stop();
        VisibleChanged += (_, _) => { if (!Visible) _dismiss.Stop(); };
        _dismiss.Tick += (_, _) => {
            // A held drag can leave Revit before entering WebView2; wait for its drop/activation.
            if (Control.MouseButtons != MouseButtons.None) return;
            _dismiss.Stop();
            if (ShouldDismiss(TopMost, ContainsFocus, OwnsForeground())) Hide();
        };
        DpiChanged += (_, e) => { e.Cancel = true; BeginInvoke(() => Rehome(Screen.FromRectangle(e.SuggestedRectangle).WorkingArea, DeviceDpi)); };
        Resize += (_, _) => UpdateLimits();
        LocationChanged += (_, _) => UpdateLimits();
    }

    internal void SetPinned(bool pinned) { TopMost = pinned; PinChanged?.Invoke(this, EventArgs.Empty); }
    internal static bool ShouldDismiss(bool pinned, bool focused, bool ownedDialog) => !pinned && !focused && !ownedDialog;

    private bool OwnsForeground() {
        for (var window = GetForegroundWindow(); window != IntPtr.Zero; window = GetWindow(window, 4))
            if (window == Handle || IsChild(Handle, window)) return true;
        return false;
    }

    internal void ConfigureFrame(WebView2 view) {
        _view = view;
        var policy = 2;
        DwmSetWindowAttribute(Handle, 2, ref policy, sizeof(int));
        var round = 2;
        DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x37);
        SizeChanged += (_, _) => ClipView();
        ClipView();
    }

    private void ClipView() {
        if (_view is null) return;
        var margins = new NativeMargins { Left = 1, Right = 1, Top = 1, Bottom = 1 };
        DwmExtendFrameIntoClientArea(Handle, ref margins);
        var old = _view.Region;
        _view.Region = new Region(ContentClipBounds(ClientSize, 1));
        old?.Dispose();
    }

    public void PositionAboveTaskbar() {
        if (_positioned && Screen.FromRectangle(Bounds).WorkingArea.Contains(Bounds)) return;
        var work = Screen.FromPoint(Cursor.Position).WorkingArea;
        Location = work.Location;
        Rehome(work, DeviceDpi);
    }
    public void Rehome() => Rehome(Screen.FromRectangle(Bounds).WorkingArea, DeviceDpi);
    private void Rehome(Rectangle work, int dpi) { UpdateLimits(work, dpi); Bounds = HomeBoundsFor(work, dpi); _positioned = true; }
    private void UpdateLimits() => UpdateLimits(Screen.FromRectangle(Bounds).WorkingArea, DeviceDpi);
    private void UpdateLimits(Rectangle work, int dpi) {
        MinimumSize = Size.Empty;
        MaximumSize = MaximumFor(work.Size, dpi);
        MinimumSize = new Size(Math.Min((int)Math.Round(360 * dpi / 96d), MaximumSize.Width),
            Math.Min((int)Math.Round(360 * dpi / 96d), MaximumSize.Height));
    }
    // Keep the 560 default on short screens; larger panels stop at half the work area.
    internal static Size MaximumFor(Size work, int dpi) => new(
        Math.Min(work.Width, Math.Max((int)Math.Round(560 * dpi / 96d), work.Width / 2)),
        Math.Min(work.Height, Math.Max((int)Math.Round(560 * dpi / 96d), work.Height / 2)));
    internal static Rectangle HomeBoundsFor(Rectangle work, int dpi) {
        var gutter = Math.Max(0, (int)Math.Round(20 * dpi / 96d));
        var x = Math.Min(gutter, Math.Max(0, (work.Width - 1) / 2));
        var y = Math.Min(gutter, Math.Max(0, (work.Height - 1) / 2));
        var size = SizeFor(new Size(Math.Max(0, work.Width - 2 * x), Math.Max(0, work.Height - 2 * y)), dpi);
        return new Rectangle(work.Right - x - size.Width, work.Bottom - y - size.Height, size.Width, size.Height);
    }
    internal static Size SizeFor(Size work, int dpi) => new(Math.Min((int)Math.Round(560 * dpi / 96d), work.Width), Math.Min((int)Math.Round(560 * dpi / 96d), work.Height));
    internal static Rectangle ContentClipBounds(Size client, int border) => new(border, border, Math.Max(0, client.Width - 2 * border), Math.Max(0, client.Height - 2 * border));

    protected override void WndProc(ref Message message) {
        if (message.Msg == _taskbarCreated) TaskbarRestarted?.Invoke(this, EventArgs.Empty);
        if (message.Msg == 0x112 && ((int)message.WParam & 0xfff0) is 0xf030 or 0xf020) return;
        if (_view is not null) {
            if (message.Msg == 0x83 && message.WParam != IntPtr.Zero) { message.Result = IntPtr.Zero; return; }
            if (message.Msg == 0x84) {
                var packed = message.LParam.ToInt64();
                var p = PointToClient(new Point((short)(packed & 65535), (short)((packed >> 16) & 65535)));
                var edge = GetSystemMetricsForDpi(32, (uint)DeviceDpi) + GetSystemMetricsForDpi(92, (uint)DeviceDpi);
                var left = p.X < edge; var right = p.X >= ClientSize.Width - edge;
                var top = p.Y < edge; var bottom = p.Y >= ClientSize.Height - edge;
                var hit = top ? (left ? 13 : right ? 14 : 12) : bottom ? (left ? 16 : right ? 17 : 15) : left ? 10 : right ? 11 : 1;
                if (hit != 1) { message.Result = (IntPtr)hit; return; }
            }
        }
        base.WndProc(ref message);
    }
    protected override void Dispose(bool disposing) { if (disposing) _dismiss.Dispose(); base.Dispose(disposing); }
    [StructLayout(LayoutKind.Sequential)] private struct NativeMargins { public int Left, Right, Top, Bottom; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterWindowMessage(string message);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr window);
    [DllImport("user32.dll")] private static extern int GetSystemMetricsForDpi(int index, uint dpi);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr window, uint attribute, ref int value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmExtendFrameIntoClientArea(IntPtr window, ref NativeMargins margins);
}

internal static class TrayPin {
    internal static bool Load(string path) {
        try { return JsonSerializer.Deserialize<bool>(File.ReadAllText(path)); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return false; }
    }
    internal static void Save(string path, bool pinned) {
        try { TrayState.Save(path, pinned); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
