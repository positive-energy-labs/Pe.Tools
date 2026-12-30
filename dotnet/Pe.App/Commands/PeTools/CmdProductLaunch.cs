using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Host;
using Serilog;

namespace Pe.App.Commands.PeTools;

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
    protected override string Route => "/";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPea : ProductLaunchCommand {
    protected override string Route => "/pea";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdFamilyAudit : ProductLaunchCommand {
    protected override string Route => "/families";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdTakeoffsWeb : ProductLaunchCommand {
    protected override string Route => "/takeoffs";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsWeb : ProductLaunchCommand {
    protected override string Route => "/pods";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsScheduleCreator : ProductLaunchCommand {
    protected override string Route => "/pods?view=schedules";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsScheduleCapture : ProductLaunchCommand {
    protected override string Route => "/pods?view=schedule-capture";
}

[Transaction(TransactionMode.Manual)]
public sealed class CmdPodsFamilies : ProductLaunchCommand {
    protected override string Route => "/pods?view=families";
}
