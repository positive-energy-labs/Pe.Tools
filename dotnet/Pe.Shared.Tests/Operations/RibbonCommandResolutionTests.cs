using Pe.Revit.Global.Ui;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class RibbonCommandResolutionTests {
    [Test]
    public void Supported_builtin_command_resolves_directly_without_ribbon_walk() {
        var resolvedCalls = 0;
        var (resolved, error) = Ribbon.ResolvePostableCommand<string>(
            "ID_OBJECTS_WALL",
            (string id, out bool held) => {
                held = false;
                return id == "ID_OBJECTS_WALL";
            },
            id => {
                resolvedCalls++;
                return id;
            });

        Assert.That(error, Is.Null);
        Assert.That(resolved, Is.EqualTo("ID_OBJECTS_WALL"));
        Assert.That(resolvedCalls, Is.EqualTo(1));
    }

    [Test]
    public void Held_builtin_command_is_refused_before_command_resolution() {
        var resolvedCalls = 0;
        var (resolved, error) = Ribbon.ResolvePostableCommand<string>(
            "ID_FILE_SAVE",
            (string _, out bool held) => {
                held = true;
                return true;
            },
            id => {
                resolvedCalls++;
                return id;
            });

        Assert.That(resolved, Is.Null);
        Assert.That(error?.Message, Does.Contain("held"));
        Assert.That(resolvedCalls, Is.EqualTo(0));
    }

    [TestCase("")]
    [TestCase("   ")]
    [TestCase("ID_UNKNOWN_PE_FIXTURE")]
    [TestCase("CustomCtrl_%CustomCtrl_%Pe%Toolbar command")]
    public void Non_builtin_or_blank_command_is_refused_before_command_resolution(string commandId) {
        var resolvedCalls = 0;
        var (resolved, error) = Ribbon.ResolvePostableCommand<string>(
            commandId,
            (string _, out bool held) => {
                held = false;
                return false;
            },
            id => {
                resolvedCalls++;
                return id;
            });

        Assert.That(resolved, Is.Null);
        Assert.That(error?.Message, Does.Contain("built-in"));
        Assert.That(resolvedCalls, Is.EqualTo(0));
    }

    [Test]
    public void Unavailable_command_refusal_from_CanPostCommand_propagates() {
        var (resolved, error) = Ribbon.ResolvePostableCommand<string>(
            "ID_OBJECTS_WALL",
            (string _, out bool held) => {
                held = false;
                return true;
            },
            _ => new InvalidOperationException("The command is currently unavailable in Revit."));

        Assert.That(resolved, Is.Null);
        Assert.That(error?.Message, Does.Contain("unavailable"));
    }
}
