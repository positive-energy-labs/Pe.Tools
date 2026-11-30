using Autodesk.Revit.Attributes;
using Autodesk.Revit.UI;
using Pe.App.Analytics;
using Pe.App.Commands.Palette.CommandPalette;
using Pe.App.Commands.Palette.ScriptPalette;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.Ui.Core;
using Pe.Revit.Ui.Core.Services;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.StorageRuntime;
using Serilog;
using System.Diagnostics;
using System.Text.RegularExpressions;

namespace Pe.App.Commands.Palette;

/// <summary>
///     The "Do" palette brings Revit commands and Pod scripts together.
///     Tabs are type-erased over <see cref="IPaletteListItem" /> so heterogeneous item
///     types coexist; each tab's action casts back to its own type.
/// </summary>
[Transaction(TransactionMode.Manual)]
public class CmdPltCommands : IExternalCommand {
    internal const string Title = "Do";

    public Result Execute(
        ExternalCommandData commandData,
        ref string message,
        ElementSet elementSet
    ) => Show(commandData.Application);

    internal static Result Show(UIApplication uiapp) {
        try {
            // Docked palette acts like a command line: the ribbon shortcut summons + focuses it.
            if (PaletteDock.TrySummonDocked(Title))
                return Result.Succeeded;

            var persistence = StorageClient.Default.Module(nameof(CmdPltCommands));

            var commandHelper = new PostableCommandHelper(persistence);

            var window = PaletteFactory.Create(Title,
                new PaletteOptions<IPaletteListItem> {
                    Persistence = (persistence, item => item switch {
                        PostableCommandItem c => c.Command.Value,
                        PodScriptTaskItem p => p.Id,
                        _ => item.TextPrimary
                    }),
                    SearchConfig = SearchConfig.PrimaryAndSecondary(),
                    Tabs = [
                        new TabDefinition<IPaletteListItem>(
                            "Commands",
                            () => BuildSelectableItems(commandHelper.GetAllCommands()),
                            new PaletteAction<IPaletteListItem> {
                                Name = "Execute",
                                Execute = item => {
                                    if (item is not PostableCommandItem command) return;
                                    var (success, error) = Revit.Global.Lib.Commands.Execute(uiapp, command.Command);
                                    RevitReceipts.PaletteAction(ReceiptPaletteTab.Commands, success);
                                    if (error is not null) Log.Error(error, "Palette command failed.");
                                    if (success) commandHelper.UpdateCommandUsage(command.Command);
                                },
                                CanExecute = item => item is PostableCommandItem command &&
                                                     Revit.Global.Lib.Commands.IsAvailable(uiapp, command.Command)
                            }
                        ),
                        new TabDefinition<IPaletteListItem>(
                            "Scripts",
                            BuildPodScriptItems,
                            new PaletteAction<IPaletteListItem> {
                                Name = "Run — safe (changes discarded)",
                                Execute = item => {
                                    if (item is not PodScriptTaskItem pod) return;
                                    RevitReceipts.PaletteAction(ReceiptPaletteTab.Scripts, mode: ReceiptPaletteMode.ReadOnly);
                                    PodScriptRunner.Run(uiapp, pod, full: false);
                                }
                            },
                            new PaletteAction<IPaletteListItem> {
                                Name = "Run — full (can modify model)",
                                Execute = item => {
                                    if (item is not PodScriptTaskItem pod) return;
                                    // A declared ReadOnly entrypoint is a read here too; the receipt says what ran.
                                    RevitReceipts.PaletteAction(ReceiptPaletteTab.Scripts,
                                        mode: pod.Entrypoint.RunMode(full: true) == ScriptPermissionMode.ReadOnly
                                            ? ReceiptPaletteMode.ReadOnly : ReceiptPaletteMode.Write);
                                    PodScriptRunner.Run(uiapp, pod, full: true);
                                }
                            }
                        ) { FilterKeySelector = item => (item as PodScriptTaskItem)?.PodName ?? string.Empty }
                    ]
                });
            window.Show();

            return Result.Succeeded;
        } catch (Exception ex) {
            Log.Error(ex, "Error opening command palette.");
            throw new InvalidOperationException($"Error opening command palette: {ex.Message}");
        }
    }

    /// <summary>
    ///     Every entrypoint of every valid pod becomes a palette item. Invalid pods are skipped
    ///     here (the CLI/agent `pod.list` surface reports their diagnostics).
    /// </summary>
    private static IEnumerable<IPaletteListItem> BuildPodScriptItems() =>
        new ScriptPodPreparationService().List()
            .OfType<PreparedPod>()
            .SelectMany(pod => pod.Manifest.Entrypoints.Select(entrypoint => (IPaletteListItem)new PodScriptTaskItem {
                Key = pod.Contributions.Single(row => row.Kind == "script" && row.MemberPath == entrypoint.SourcePath).Key,
                PodId = pod.Manifest.Id,
                WorkspaceKey = System.IO.Path.GetFileName(pod.Folder),
                PodName = pod.Manifest.Name,
                Entrypoint = entrypoint
            }));

    private static List<IPaletteListItem> BuildSelectableItems(IEnumerable<PostableCommandItem> commandItems) {
        var selectableItems = new List<IPaletteListItem>();

        foreach (var item in commandItems) {
            if (string.IsNullOrEmpty(item.Name) || !item.Name.Contains(';')) {
                var normalizedItem = item;
                if (!string.IsNullOrEmpty(item.Name) && item.Name.Contains(':')) {
                    normalizedItem = new PostableCommandItem {
                        Command = item.Command,
                        Name = Regex.Replace(item.Name, ":(?! )", ": "),
                        UsageCount = item.UsageCount,
                        LastUsed = item.LastUsed,
                        Shortcuts = [.. item.Shortcuts],
                        Paths = [.. item.Paths],
                        ImageSource = item.ImageSource
                    };
                }

                selectableItems.Add(normalizedItem);
                continue;
            }

            // Split name on semicolons and create separate items for each
            var names = item.Name.Split(';')
                .Select(n => n.Trim())
                .Where(n => !string.IsNullOrEmpty(n))
                .Select(n => Regex.Replace(n, ":(?! )", ": "));

            foreach (var name in names) {
                selectableItems.Add(new PostableCommandItem {
                    Command = item.Command,
                    Name = name,
                    UsageCount = item.UsageCount,
                    LastUsed = item.LastUsed,
                    Shortcuts = [.. item.Shortcuts],
                    Paths = [.. item.Paths],
                    ImageSource = item.ImageSource
                });
            }
        }

        return selectableItems;
    }
}
