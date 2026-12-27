using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Pe.App.Shell;

namespace Pe.App.Commands;

[Transaction(TransactionMode.Manual)]
public class CmdCacheParametersService : IExternalCommand {
    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) =>
        PeAppShell.CacheParametersServiceCommand.Execute(commandData, ref message, elements);
}
