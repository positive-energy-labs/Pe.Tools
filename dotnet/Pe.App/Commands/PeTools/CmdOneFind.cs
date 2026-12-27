using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Shell;
using Serilog;

namespace Pe.App.Commands.PeTools;

[Transaction(TransactionMode.Manual)]
public sealed class CmdOneFind : IExternalCommand {
    internal static void SeedDefaultShortcut(string revitYear) {
        try {
            _ = PeAppShell.SeedShortcutSlot.TryInvoke(seed => seed(revitYear));
        } catch (Exception error) {
            Log.Debug(error, "Could not seed the One Find keyboard shortcut for Revit {RevitYear}", revitYear);
        }
    }

    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        PeToolsProduct.Toolbar?.Find?.Show(data.Application) == true ? Result.Succeeded : Result.Cancelled;
}
