using Newtonsoft.Json.Linq;
using NUnit.Framework;
using Pe.App.Toolbar;

namespace Pe.Shared.Tests;

public sealed class ToolbarPageNavigationTests {
    private static readonly Uri Destination = new("http://localhost:5180/pages/foo?view=1#top");

    [TestCase(null, null, 2, false)]
    [TestCase("/pages/other/?target=A&session=S1", "current", 2, false)]
    [TestCase("/pages/foo?target=A&session=S1", "current", 2, false)]
    [TestCase("/pages/foo/?target=B&session=S1", "current", 2, false)]
    [TestCase("/pages/foo/?target=A&session=S2", "current", 2, false)]
    [TestCase("/pages/foo/?target=A&session=S1", "stale", 2, false)]
    [TestCase("/pages/foo/?target=A&session=S1", "current", 1, false)]
    [TestCase("/pages/foo/?target=A&session=S1", "current", 2, true)]
    public void Pane_needs_the_mounted_Page_from_this_navigation(
        string? source, string? proof, int observedVersion, bool expected) {
        var frame = new Uri(Destination, "/pages/foo/?target=A&session=S1");
        var mounted = source is null ? null :
            new JObject { ["source"] = new Uri(Destination, source).AbsoluteUri, ["proof"] = proof };
        Assert.That(ToolbarPageNavigation.IsMountedPaneFrame(frame, "current", 2, (ulong)observedVersion, mounted),
            Is.EqualTo(expected));
    }

    [TestCase("/pages/Mine.Page/", true)]
    [TestCase("/pages/project-pod--strip/?target=project-one", true)]
    [TestCase("/bind/", false)]
    [TestCase("/pages/", false)]
    [TestCase("/pages/foo/index.html", false)]
    public void Strip_navigation_marks_only_canonical_page_addresses(string path, bool expected) =>
        Assert.That(ToolbarPageNavigation.IsCanonicalPage(new Uri(Destination, path)), Is.EqualTo(expected));

    [TestCase("http://localhost:5180/pages/foo/", true)]
    [TestCase("HTTP://LOCALHOST:5180/pages/foo", true)]
    [TestCase("http://localhost:5180/pages/foo?view=2#bottom", true)]
    [TestCase("http://example.test:5180/pages/foo", false)]
    [TestCase("https://localhost:5180/pages/foo", false)]
    [TestCase("http://localhost:5181/pages/foo", false)]
    [TestCase("http://localhost:5180/pages/bar", false)]
    [TestCase("http://localhost:5180/pages/foobar", false)]
    [TestCase("http://localhost:5180/pages/Foo", false)]
    public void Hosted_page_identity(string source, bool expected) =>
        Assert.That(ToolbarPageNavigation.MatchesHostedPage(new Uri(source), Destination), Is.EqualTo(expected));

    [TestCase("/pages/foo/?target=A&session=S1", "/bind?view=true", true, false)]
    [TestCase("/settings?target=A", "/settings?target=A", false, true)]
    [TestCase("/settings?target=A", "/settings?target=B", true, false)]
    [TestCase("/settings?target=A", "/ducts?target=A", true, false)]
    [TestCase("/settings?target=A", "/settings/?target=A", true, false)]
    [TestCase("/settings?target=A", "http://localhost:5175/settings?target=A", true, true)]
    [TestCase("/settings?target=A", "http://localhost:5175/settings?target=A", false, false)]
    [TestCase("/settings?target=A", "/bind?view=true", true, false)]
    [TestCase("/pages/foo/?target=A&session=S1", "http://elsewhere.test/bind?view=true", true, false)]
    public void Pane_load_must_match_the_destination_or_its_hosted_page_shell(
        string destination, string loaded, bool redirected, bool expected) {
        var target = new Uri(Destination, destination);
        Assert.That(ToolbarPageNavigation.MatchesPane(new Uri(Destination, loaded), target, redirected ? target : null),
            Is.EqualTo(expected));
    }

    [Test]
    public void Frontend_port_alias_requires_a_redirect_from_the_requested_host_port() {
        var source = new Uri("http://localhost:5175/settings");
        var target = new Uri(Destination, "/settings");
        Assert.That(ToolbarPageNavigation.MatchesPane(source, target, source), Is.False);
    }

    [TestCase("foo", "A", "A", "S1", true, true)]
    [TestCase("bar", "A", "A", "S1", true, false)]
    [TestCase("foo", "B", "A", "S1", true, false)]
    [TestCase("foo", "A", "B", "S1", true, false)]
    [TestCase("foo", "A", "A", "S2", true, false)]
    [TestCase("foo", "A", "A", null, true, false)]
    [TestCase("foo", "A", "A", "S1", false, false)]
    public void Bind_redirect_requires_the_exact_page_view_and_scope(
        string slug, string shellTarget, string frameTarget, string? session, bool view, bool expected) {
        var page = Uri.EscapeDataString($$"""{"kind":"ids","ids":["name:[\"{{slug}}\"]"]}""");
        var query = Uri.EscapeDataString(session is null ? $$"""{"target":"{{frameTarget}}"}"""
            : $$"""{"target":"{{frameTarget}}","session":"{{session}}"}""");
        var source = new Uri($"http://localhost:5175/bind?page={page}&view={view.ToString().ToLowerInvariant()}&query={query}&target={shellTarget}");
        var target = new Uri(Destination, "/pages/foo/?target=A&session=S1");
        Assert.That(ToolbarPageNavigation.MatchesPane(source, target, target), Is.EqualTo(expected));
    }

    [Test]
    public void Reopening_after_a_pane_spa_move_requires_the_new_frame() {
        var target = new Uri(Destination, "/pages/foo/?target=A&session=S1");
        var page = Uri.EscapeDataString("""{"kind":"ids","ids":["name:[\"foo\"]"]}""");
        var query = Uri.EscapeDataString("""{"target":"A","session":"S1"}""");
        var bind = new Uri(target, $"/bind?page={page}&view=true&query={query}&target=A");
        var old = new JObject { ["source"] = target.AbsoluteUri, ["proof"] = "first" };
        Assert.That(ToolbarPageNavigation.MatchesPane(bind, target, target), Is.True);
        Assert.That(ToolbarPageNavigation.IsMountedPaneFrame(target, "first", 1, 1, old), Is.True);
        Assert.That(ToolbarPageNavigation.MatchesPane(new Uri(target, "/settings"), target, target), Is.False);
        Assert.That(ToolbarPageNavigation.IsMountedPaneFrame(target, "first", 1, 3, old), Is.False);
        var reopened = new JObject { ["source"] = target.AbsoluteUri, ["proof"] = "third" };
        Assert.That(ToolbarPageNavigation.IsMountedPaneFrame(target, "third", 3, 3, reopened), Is.True);
    }

    [Test]
    public void Bind_redirect_accepts_the_host_codec_link_for_a_path_with_a_line_separator() {
        // Captured from the Host's routeAddress("bind").link for a target containing U+2028.
        const string scope = "file%3AC%3A%2FModels%2FArea%E2%80%A8One.rvt";
        var target = new Uri(Destination, $"/pages/foo/?target={scope}&session=S1");
        var source = new Uri("http://localhost:5175/bind?page=%7B%22kind%22%3A%22ids%22%2C%22ids%22%3A%5B%22name%3A%5B%5C%22foo%5C%22%5D%22%5D%7D" +
            $"&view=true&query=%7B%22target%22%3A%22{scope}%22%2C%22session%22%3A%22S1%22%7D&target={scope}");
        Assert.That(ToolbarPageNavigation.MatchesPane(source, target, target), Is.True);
    }

    [TestCase("""{"target":"A","session":"S1","\u0073ession":"S1"}""")]
    [TestCase("""{"target":"A","session":"S1",}""")]
    [TestCase("""{"target":"A","session":"\uD800"}""")]
    [TestCase("""{"target":"A","session":1}""")]
    [TestCase("""[{"target":"A","session":"S1"}]""")]
    public void Bind_redirect_refuses_duplicate_or_invalid_frame_scope(string query) {
        const string page = "%7B%22kind%22%3A%22ids%22%2C%22ids%22%3A%5B%22name%3A%5B%5C%22foo%5C%22%5D%22%5D%7D";
        var source = new Uri($"http://localhost:5175/bind?page={page}&view=true&query={Uri.EscapeDataString(query)}&target=A");
        var target = new Uri(Destination, "/pages/foo/?target=A&session=S1");
        Assert.That(ToolbarPageNavigation.MatchesPane(source, target, target), Is.False);
    }

    [TestCase(false, false, false)]
    [TestCase(true, false, true)]
    [TestCase(false, true, true)]
    public void Same_target_is_skipped_only_when_ready_or_loading(bool ready, bool navigating, bool expected) =>
        Assert.That(ToolbarPageNavigation.ShouldSkipNavigation(Destination, Destination, ready, navigating),
            Is.EqualTo(expected));

    [TestCase("http://localhost:5180/pages/foo?view=2#top")]
    [TestCase("http://localhost:5180/pages/foo?view=1#bottom")]
    public void Changes_to_query_or_fragment_are_explicit_navigation(string target) =>
        Assert.That(ToolbarPageNavigation.ShouldSkipNavigation(new Uri(target), Destination, ready: true, navigating: false),
            Is.False);

    [Test]
    public async Task Cold_focus_waits_for_the_captured_page_to_be_ready() {
        var focus = new ToolbarFocusRequest(Destination);
        focus.Observe(Destination, available: true, ready: false);
        Assert.That(focus.Ready.IsCompleted, Is.False);
        focus.Observe(Destination, available: true, ready: true);
        Assert.That(await focus.Ready, Is.True);
    }

    [TestCase(false, 2, false)]
    [TestCase(true, 9, false)]
    [TestCase(true, 1, true)]
    [TestCase(true, 2, true)]
    public void Focus_returns_only_from_the_foreground_webview(bool foreground, int focused, bool expected) =>
        Assert.That(ToolbarFocusRequest.CanRestoreDrawing(foreground, 1, focused, (parent, child) => parent == 1 && child == 2),
            Is.EqualTo(expected));

    [TestCase("http://localhost:5180/pages/bar?view=1#top", true)]
    [TestCase("http://localhost:5180/pages/foo?view=2#top", true)]
    [TestCase("http://localhost:5180/pages/foo?view=1#top", false)]
    public async Task New_destination_or_hidden_tier_retires_pending_focus(string current, bool available) {
        var focus = new ToolbarFocusRequest(Destination);
        focus.Observe(new Uri(current), available, ready: false);
        focus.Observe(Destination, available: true, ready: true);
        Assert.That(await focus.Ready, Is.False);
    }

    [Test]
    public void Newer_focus_cancels_the_older_wait_even_if_its_page_becomes_ready() {
        using var newer = new CancellationTokenSource();
        var focus = new ToolbarFocusRequest(Destination);
        var older = focus.Ready.WaitAsync(newer.Token);
        newer.Cancel();
        focus.Observe(Destination, available: true, ready: true);
        Assert.CatchAsync<OperationCanceledException>(async () => await older);
    }
}
