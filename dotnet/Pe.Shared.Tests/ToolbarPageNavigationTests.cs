using NUnit.Framework;
using Pe.App.Toolbar;

namespace Pe.Shared.Tests;

public sealed class ToolbarPageNavigationTests {
    private static readonly Uri Destination = new("http://localhost:5180/pages/foo?view=1#top");

    [TestCase("/pages/Mine.Page/", true)]
    [TestCase("/pages/project-pod--strip/?target=project-one", true)]
    [TestCase("/page/", false)]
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

    [TestCase("/page?place=123", true)]
    [TestCase("http://localhost:5180/page?place=123", false)]
    [TestCase("//localhost:5180/page?place=123", false)]
    [TestCase("//elsewhere.test/page?place=123", false)]
    [TestCase("/\\elsewhere.test/page?place=123", false)]
    [TestCase(" /page?place=123", false)]
    public void Pane_opens_only_a_same_origin_path(string href, bool expected) =>
        Assert.That(ToolbarPageNavigation.SameOrigin(Destination, href) is not null, Is.EqualTo(expected));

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
