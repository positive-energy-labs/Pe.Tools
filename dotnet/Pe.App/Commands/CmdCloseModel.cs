using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Shell;

namespace Pe.App.Commands;

[Transaction(TransactionMode.Manual)]
public class CmdCloseModel : IExternalCommand {
    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) =>
        PeAppShell.CloseModelCommand.Execute(commandData, ref message, elements);
}
