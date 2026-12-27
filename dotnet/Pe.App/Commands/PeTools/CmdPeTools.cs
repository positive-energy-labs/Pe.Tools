using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Shell;

namespace Pe.App.Commands.PeTools;

[Transaction(TransactionMode.Manual)]
public class CmdPeTools : IExternalCommand {
    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) =>
        PeAppShell.PeToolsCommand.Execute(commandData, ref message, elements);
}
