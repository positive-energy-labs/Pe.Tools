using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Host;
using Serilog;

namespace Pe.App.Commands.PeTools;

/// <summary>Thin browser entrypoint. Product routes own target selection; a ribbon click does not resume Work.</summary>
public abstract class ProductLaunchCommand : IExternalCommand {
    protected abstract string Route { get; }

    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements) {
        try {
            var launch = TsHostLauncher.EnsureRunning();
            if (!launch.Success && !launch.WatcherOwnsStartup) {
                message = launch.Message;
                return Result.Failed;
            }

            if (!PeToolsBrowser.TryLaunchRoute(this.Route)) {
                message = "Could not open Pe.Tools in your browser. Use Connection / Setup to inspect the host.";
                return Result.Failed;
            }

            Log.Information("Opened Pe.Tools product route {Route}; the product owns target selection", this.Route);
            return Result.Succeeded;
        } catch (Exception ex) {
            Log.Error(ex, "Pe.Tools product launch failed for {Route}", this.Route);
            message = ex.Message;
            return Result.Failed;
        }
    }
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPeToolsHome : ProductLaunchCommand {
    protected override string Route => PeRoutes.Home.Path;
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPea : ProductLaunchCommand {
    protected override string Route => PeRoutes.Pea.Path;
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdFamilyAudit : ProductLaunchCommand {
    protected override string Route => PeRoutes.Families.Path;
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdTakeoffsWeb : ProductLaunchCommand {
    protected override string Route => PeRoutes.Takeoffs.Path;
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsWeb : ProductLaunchCommand {
    protected override string Route => PeRoutes.Pods.Path;
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsScheduleCreator : ProductLaunchCommand {
    protected override string Route => $"{PeRoutes.Pods.Path}?{PeRoutes.Pods.Keys.View}=schedules";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsScheduleCapture : ProductLaunchCommand {
    protected override string Route => $"{PeRoutes.Pods.Path}?{PeRoutes.Pods.Keys.View}=schedule-capture";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsFFManager : ProductLaunchCommand {
    protected override string Route => $"{PeRoutes.Pods.Path}?{PeRoutes.Pods.Keys.View}=families";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsFFMigrator : ProductLaunchCommand {
    protected override string Route => $"{PeRoutes.Pods.Path}?{PeRoutes.Pods.Keys.View}=families";
}
