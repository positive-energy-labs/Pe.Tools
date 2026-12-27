using System.Text.RegularExpressions;
using Pe.Host.Tray;

namespace Pe.Shared.Portable.Tests;

public class TrayActivityDetailTests {
    [TestCase("meet.example.com/abc-defg-hij", "meet.example.com/abc-defg-hij")]
    [TestCase("  https://example.com/a/b?token=secret&x=1  ", "https://example.com/a/b")]
    [TestCase("example.com/doc#section-2.1/intro", "example.com/doc#section-2.1/intro")]
    [TestCase("example.com/doc?x=1#top", "example.com/doc#top")]
    [TestCase("example.com/app#/route?id=7", "example.com/app")]
    [TestCase("example.com/app#access_token=abc", "example.com/app")]
    [TestCase("example.com/app#caf\u00e9", "example.com/app")]
    [TestCase("localhost:5173/x", "localhost:5173/x")]
    [TestCase("how do i reset a password", null)]
    [TestCase("hunter2", null)]
    [TestCase("?q=only", null)]
    [TestCase("", null)]
    [TestCase(null, null)]
    public void AnAddressLosesItsQueryAndAnyFragmentThatIsNotAPlainAnchor(string? raw, string? expected) =>
        Assert.That(ActivityDetailRules.Clean(DetailKind.Address, raw), Is.EqualTo(expected));

    [Test]
    public void TextIsTrimmedCappedAndNeverEmpty() {
        Assert.That(ActivityDetailRules.Clean(DetailKind.Text, "  7 of 18 "), Is.EqualTo("7 of 18"));
        Assert.That(ActivityDetailRules.Clean(DetailKind.Text, "Page Number Page 2 of 5", "Page Number "), Is.EqualTo("Page 2 of 5"));
        Assert.That(ActivityDetailRules.Clean(DetailKind.Text, "Page Number   ", "Page Number "), Is.Null);
        Assert.That(ActivityDetailRules.Clean(DetailKind.Text, "   "), Is.Null);
        Assert.That(ActivityDetailRules.Clean(DetailKind.Text, new string('x', 600))!.Length,
            Is.EqualTo(ActivityDetailRules.MaxValue));
        Assert.That(ActivityDetailRules.Clean(DetailKind.Address, "example.com/" + new string('x', 600))!.Length,
            Is.EqualTo(ActivityDetailRules.MaxValue));
    }

    [Test]
    public void EveryRowNamesAFieldTheHostAcceptsAndASelectorAndNoApplicationReadsAFieldTwice() {
        Assert.That(ActivityDetailRules.Table, Is.Not.Empty);
        foreach (var row in ActivityDetailRules.Table) {
            Assert.That(Regex.IsMatch(row.Field, "^[a-z][a-z0-9]{0,31}$", RegexOptions.ECMAScript), row.Field);
            Assert.That(row.ClassName ?? row.AutomationId ?? row.ClassPrefix ?? row.NamePrefix, Is.Not.Null.And.Not.Empty, row.Field);
            Assert.That(row.Apps, Is.Not.Empty.And.Unique, row.Field);
        }
        var readers = ActivityDetailRules.Table.SelectMany(row => row.Apps.Select(app => (app.ToLowerInvariant(), row.Field)));
        Assert.That(readers, Is.Unique);
        Assert.That(ActivityDetailRules.For("CHROME").Select(row => row.Field), Is.EqualTo(new[] { "address" }));
        Assert.That(ActivityDetailRules.For("Revu").Select(row => row.Field), Is.EqualTo(new[] { "page" }));
        Assert.That(ActivityDetailRules.For("EXCEL").Select(row => row.Field), Is.EqualTo(new[] { "sheet" }));
        Assert.That(ActivityDetailRules.For("WINWORD").Select(row => row.Field), Is.EqualTo(new[] { "page" }));
        Assert.That(ActivityDetailRules.For("Revit"), Is.Empty);
    }

    [Test]
    public void ADeviceUserIsNamedLikeItsProcessOrItsPackage() {
        Assert.That(ActivityDetailRules.CaptureApp(@"C:#Program Files#Zoom#bin#Zoom.exe", packaged: false), Is.EqualTo("Zoom"));
        Assert.That(ActivityDetailRules.CaptureApp("MSTeams_8wekyb3d8bbwe", packaged: true), Is.EqualTo("MSTeams_8wekyb3d8bbwe"));
        Assert.That(ActivityDetailRules.CaptureApp(new string('a', 300), packaged: true).Length, Is.EqualTo(128));
    }
}
