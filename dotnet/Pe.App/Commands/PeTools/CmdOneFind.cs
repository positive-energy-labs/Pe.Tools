using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.Revit.Global.Ui;
using Pe.Shared.Product;
using Serilog;
using System.IO;

namespace Pe.App.Commands.PeTools;

/// <summary>One Find's embedded overlay. Revit 2025+ only: Pe.App.csproj drops this file on 2023/2024.</summary>
[Transaction(TransactionMode.Manual)]
public sealed class CmdOneFind : IExternalCommand {
    internal static void SeedDefaultShortcut(string revitYear) {
        try {
            var state = ProductRuntimeLayout.Current.State.ResolveModuleStatePath("OneFind");
            // Each Revit year owns a separate KeyboardShortcuts.xml.
            var marker = Path.Combine(state, $"shortcut-seeded-{revitYear}");
            ShortcutsService.Instance.SeedDefaultShortcut(typeof(CmdOneFind).FullName!, "QQ", marker);
        } catch (Exception error) {
            Log.Debug(error, "Could not seed the One Find keyboard shortcut for Revit {RevitYear}", revitYear);
        }
    }

    public Result Execute(ExternalCommandData data, ref string message, ElementSet elements) =>
        AppCore.Toolbar?.Find?.Show(data.Application) == true ? Result.Succeeded : Result.Cancelled;
}
