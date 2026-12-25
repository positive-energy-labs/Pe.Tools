using NUnit.Framework;
using Pe.Shared.RevitData;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public class RibbonCommandCatalogTests {
    private sealed record Entry(string Id, string Text, string Path, bool Enabled, string? Icon = null);

    [Test]
    public void KeepItem_preserves_leaf_items_and_builtin_parent_containers_only() {
        Assert.That(RibbonCommandCatalog.KeepItem(hasChildren: false, isBuiltIn: false), Is.True);
        Assert.That(RibbonCommandCatalog.KeepItem(hasChildren: false, isBuiltIn: true), Is.True);
        Assert.That(RibbonCommandCatalog.KeepItem(hasChildren: true, isBuiltIn: true), Is.True);
        Assert.That(RibbonCommandCatalog.KeepItem(hasChildren: true, isBuiltIn: false), Is.False);
    }

    [Test]
    public void Merge_places_qat_and_fallbacks_ahead_of_tabs_without_overriding_primary_commands() {
        var qat = new[] {
            new Entry("", "", "Quick Access Toolbar", true),
            new Entry("ID_BUTTON_UNDO", "", "Quick Access Toolbar", true, "undo.png"),
            new Entry("ID_VIEW_NEW_SECTION", "Section", "Quick Access Toolbar", true, "qat-section.png"),
            new Entry("ID_REVIT_FILE_SAVE", "Save", "Quick Access Toolbar", true, "qat-save.png"),
            new Entry("ID_VIEW_CLOSE_INACTIVE", "Close Inactive", "Quick Access Toolbar", true, "close.png")
        };
        var fileMenu = new[] {
            new Entry("ID_REVIT_FILE_SAVE", "Save", "File", true, "file-save.png")
        };
        var ribbonTabs = new[] {
            new Entry("ID_VIEW_NEW_SECTION", "Section", "View > Create", false, "tab-section-disabled.png"),
            new Entry("ID_VIEW_NEW_SECTION", "Section", "View > Create", true, "tab-section.png"),
            new Entry("ID_WALL_ARCHITECTURE", "Wall", "Architecture > Build", true, "wall.png")
        };
        var fallbacks = new[] {
            new Entry("ID_BUTTON_UNDO", "Undo", "Quick Access Toolbar", true),
            new Entry("ID_BUTTON_REDO", "Redo", "Quick Access Toolbar", true)
        };

        var merged = RibbonCommandCatalog.Merge(
            qat, fileMenu, ribbonTabs, fallbacks,
            e => e.Id, e => e.Enabled,
            (discovered, fallback) => string.IsNullOrWhiteSpace(discovered.Text)
                ? discovered with { Text = fallback.Text }
                : discovered);

        Assert.That(merged.Select(e => e.Id).ToArray(), Is.EqualTo(new[] {
            "ID_BUTTON_UNDO",
            "ID_VIEW_CLOSE_INACTIVE",
            "ID_BUTTON_REDO",
            "ID_REVIT_FILE_SAVE",
            "ID_VIEW_NEW_SECTION",
            "ID_WALL_ARCHITECTURE"
        }));

        Assert.That(merged[0], Is.EqualTo(new Entry("ID_BUTTON_UNDO", "Undo", "Quick Access Toolbar", true, "undo.png")));
        Assert.That(merged[2], Is.EqualTo(new Entry("ID_BUTTON_REDO", "Redo", "Quick Access Toolbar", true)));
        Assert.That(merged[3].Path, Is.EqualTo("File"));
        Assert.That(merged[4], Is.EqualTo(new Entry("ID_VIEW_NEW_SECTION", "Section", "View > Create", true, "tab-section.png")));
    }

    [Test]
    public void Merge_guarantees_undo_and_redo_within_small_max_rows_when_qat_is_empty() {
        var ribbonTabs = Enumerable.Range(1, 50)
            .Select(i => new Entry($"ID_TAB_CMD_{i}", $"Command {i}", "Tab > Panel", true))
            .ToArray();
        var fallbacks = new[] {
            new Entry("ID_BUTTON_UNDO", "Undo", "Quick Access Toolbar", true),
            new Entry("ID_BUTTON_REDO", "Redo", "Quick Access Toolbar", true)
        };

        var page = RibbonCommandCatalog.Merge(
            [], [], ribbonTabs, fallbacks, e => e.Id, e => e.Enabled).Take(5).ToArray();

        Assert.That(page.Select(e => e.Id).Take(2).ToArray(), Is.EqualTo(new[] { "ID_BUTTON_UNDO", "ID_BUTTON_REDO" }));
    }
}
