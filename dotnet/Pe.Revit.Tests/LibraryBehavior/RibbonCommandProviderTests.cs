using Pe.App.Generation.Ui;

namespace Pe.Revit.Tests;

[TestFixture]
public class RibbonCommandProviderTests {
    [Test]
    public void Project_commands_follow_Revit_availability(UIApplication uiApplication) {
        PostableCommand[] commands = [
            PostableCommand.SynchronizeNow, PostableCommand.SynchronizeAndModifySettings, PostableCommand.Close,
            PostableCommand.ExitRevit, PostableCommand.SaveAsProject, PostableCommand.RestoreBackup
        ];
        foreach (var command in commands) {
            var id = RevitCommandId.LookupPostableCommandId(command).Name;
            var (resolved, error) = Ribbon.ResolvePostableCommand(uiApplication, id);
            Assert.That(RibbonCommands.IsBuiltinRibbonCommand(id), Is.True);
            if (RibbonCommands.CanPost(uiApplication, RevitCommandId.LookupPostableCommandId(command)))
                Assert.That(resolved?.Name, Is.EqualTo(id), command.ToString());
            else
                Assert.That(error?.Message, Does.Contain("currently unavailable"), command.ToString());
        }
    }

    [Test]
    public void Recognizes_Autodesk_Wall_and_refuses_add_in_or_unknown_ids(UIApplication uiApplication) {
        var wall = RevitCommandId.LookupPostableCommandId(PostableCommand.Wall).Name;
        Assert.That(RibbonCommands.IsBuiltinRibbonCommand(wall), Is.True);
        var (addIn, addInError) = Ribbon.ResolvePostableCommand(uiApplication, "CustomCtrl_%CustomCtrl_%Pe%Toolbar command");
        var (unknown, unknownError) = Ribbon.ResolvePostableCommand(uiApplication, "ID_UNKNOWN_PE_FIXTURE");
        Assert.That(addIn, Is.Null);
        Assert.That(unknown, Is.Null);
        Assert.That(addInError, Is.Not.Null);
        Assert.That(unknownError, Is.Not.Null);
    }

    [Test]
    public void Lists_and_resolves_quick_access_undo_and_redo_commands(UIApplication uiApplication) {
        var listed = Ribbon.ListCommands(uiApplication, 2000).Rows.ToDictionary(row => row.Id, StringComparer.Ordinal);
        foreach (var command in new[] { PostableCommand.Undo, PostableCommand.Redo }) {
            var revitId = RevitCommandId.LookupPostableCommandId(command);
            var id = revitId.Name;
            var canPost = RibbonCommands.CanPost(uiApplication, revitId);

            Assert.That(RibbonCommands.IsBuiltinRibbonCommand(id), Is.True, command.ToString());
            Assert.That(listed.TryGetValue(id, out var row), Is.True, command.ToString());
            Assert.That(row!.Title, Is.Not.Empty, command.ToString());
            Assert.That(row.Path, Is.Not.Empty, command.ToString());
            Assert.That(row.CanPost, Is.EqualTo(canPost), command.ToString());

            var (resolved, error) = Ribbon.ResolvePostableCommand(uiApplication, id);
            if (canPost)
                Assert.That(resolved?.Name, Is.EqualTo(id), command.ToString());
            else
                Assert.That(error?.Message, Does.Contain("currently unavailable"), command.ToString());
        }
    }
}
