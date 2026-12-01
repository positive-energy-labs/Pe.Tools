using Pe.Revit.Global.Lib;
using Pe.Revit.Global.Ui;

namespace Pe.Revit.Tests;

[TestFixture]
public class RibbonCommandProviderTests {
    [Test]
    public void Held_commands_are_refused_by_native_id(UIApplication uiApplication) {
        PostableCommand[] held = [
            PostableCommand.SynchronizeNow, PostableCommand.SynchronizeAndModifySettings, PostableCommand.Close,
            PostableCommand.ExitRevit, PostableCommand.SaveAsProject, PostableCommand.RestoreBackup
        ];
        foreach (var command in held) {
            var id = RevitCommandId.LookupPostableCommandId(command).Name;
            var (resolved, error) = Ribbon.ResolvePostableCommand(uiApplication, id);
            Assert.That(resolved, Is.Null, command.ToString());
            Assert.That(error?.Message, Does.Contain("held"), command.ToString());
        }
    }

    [Test]
    public void Recognizes_Autodesk_Wall_and_refuses_add_in_or_unknown_ids(UIApplication uiApplication) {
        var wall = RevitCommandId.LookupPostableCommandId(PostableCommand.Wall).Name;
        Assert.That(Commands.TryGetBuiltinRibbonCommand(wall, out var held), Is.True);
        Assert.That(held, Is.False);
        var (addIn, addInError) = Ribbon.ResolvePostableCommand(uiApplication, "CustomCtrl_%CustomCtrl_%Pe%Toolbar command");
        var (unknown, unknownError) = Ribbon.ResolvePostableCommand(uiApplication, "ID_UNKNOWN_PE_FIXTURE");
        Assert.That(addIn, Is.Null);
        Assert.That(unknown, Is.Null);
        Assert.That(addInError, Is.Not.Null);
        Assert.That(unknownError, Is.Not.Null);
    }
}
