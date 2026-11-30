using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Toolbar;
using Pe.Revit.Loader;
using Pe.Shared.Product;
using Serilog;

namespace Pe.App.Commands.PeTools;

internal static class ToolbarFocusCommands {
    internal static void Register(PePayloadContext context, string tabName) {
        var panel = context.Application.CreateRibbonPanel(tabName, "Toolbar focus");
        PushButtonData Bind<TCommand>(string title) where TCommand : IExternalCommand {
            var type = typeof(TCommand);
            var key = type.FullName!;
            var target = context.Commands.Bind(key, type);
            return new PushButtonData(key, title, target.AssemblyPath, target.ClassName);
        }

        _ = panel.AddStackedItems(
            Bind<CmdFocusFirmToolbar>("Focus Firm toolbar"),
            Bind<CmdFocusProjectToolbar>("Focus Project toolbar"),
            Bind<CmdFocusMineToolbar>("Focus Mine toolbar"));
    }

    internal static Result Execute(UIApplication app, HomeTier tier) {
        if (AppCore.Toolbar is not { } toolbar) return Result.Cancelled;
        toolbar.Focus.ObserveDrawingWindow(app);
        FocusAsync(toolbar.Strip(tier), app.MainWindowHandle);
        return Result.Succeeded;
    }

    private static async void FocusAsync(RibbonStripHost strip, nint revitWindow) {
        try {
            if (!await strip.FocusPageAsync(revitWindow))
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
