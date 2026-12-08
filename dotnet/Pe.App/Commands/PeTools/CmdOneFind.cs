using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;

namespace Pe.App.Commands.PeTools;

/// <summary>One Find's embedded overlay. Revit 2025+ only: Pe.App.csproj drops this file on 2023/2024.</summary>
[Transaction(TransactionMode.Manual)]
public sealed class CmdOneFind : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        AppCore.Toolbar?.Find?.Show(data.Application) == true ? Result.Succeeded : Result.Cancelled;
}
