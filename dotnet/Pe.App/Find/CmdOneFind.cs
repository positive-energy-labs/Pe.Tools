using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;

namespace Pe.App.Find;

[Transaction(TransactionMode.Manual)]
public sealed class CmdOneFind : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        AppCore.Toolbar?.Find?.Show(data.Application) == true ? Result.Succeeded : Result.Cancelled;
}
