using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;

namespace Pe.App.Commands.PeTools;

[Transaction(TransactionMode.Manual)]
public sealed class CmdOneFind : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
#if REVIT2025_OR_GREATER
        AppCore.Toolbar?.Find?.Show(data.Application) == true ? Result.Succeeded : Result.Cancelled;
#else
        // Revit 2023/2024 never bundle WebView2 (owner ruling): the same /find page opens in the external browser.
        ProductLaunchCommand.Launch("/find", ref message);
#endif
}
