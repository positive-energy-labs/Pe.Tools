using NUnit.Framework;
using Pe.App.Toolbar;

namespace Pe.Shared.Tests;

public sealed class ToolbarPageNavigationTests {
    private static readonly Uri Destination = new("http://localhost:5180/pages/foo?view=1#top");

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
}
