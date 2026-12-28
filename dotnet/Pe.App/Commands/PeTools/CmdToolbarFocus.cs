using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Host;
using Pe.App.Toolbar;
using Pe.Shared.Product;
using Serilog;

namespace Pe.App.Commands.PeTools;

internal static class ToolbarFocusCommands {
    internal static Result Execute(UIApplication app, HomeTier tier) {
        if (PeToolsProduct.Toolbar is not { } toolbar) return Result.Cancelled;
        toolbar.Focus.ObserveDrawingWindow(app.MainWindowHandle);
        FocusAsync(toolbar.Strip(tier), app, CapabilityTarget.Capture(app), app.MainWindowHandle);
        return Result.Succeeded;
    }

    private static async void FocusAsync(RibbonStripHost strip, UIApplication app, CapabilityTarget target, nint revitWindow) {
        try {
            if (!await strip.FocusPageAsync(app, target, revitWindow))
                Log.Debug("Revit toolbar Page was unavailable for keyboard focus");
        } catch (Exception error) {
            Log.Debug(error, "Could not focus the Revit toolbar");
        }
    }
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdFocusFirmToolbar : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        ToolbarFocusCommands.Execute(data.Application, HomeTier.Firm);
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdFocusProjectToolbar : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        ToolbarFocusCommands.Execute(data.Application, HomeTier.Project);
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdFocusMineToolbar : IExternalCommand {
    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        ToolbarFocusCommands.Execute(data.Application, HomeTier.User);
}
