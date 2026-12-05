using Autodesk.Revit.UI;
using Pe.App.Commands;
using Pe.Revit.Loader;
using Pe.App.Commands.AutoTag;
using Pe.App.Commands.FamilyFoundry;
using Pe.App.Commands.Palette;
using Pe.App.Commands.PeTools;
using Pe.App.Commands.Schedules;

namespace Pe.App;

/// <summary>
///     Centralized, type-safe registry for all ribbon buttons.
///     Eliminates runtime errors by ensuring compile-time validation of command types and metadata.
/// </summary>
public sealed class ButtonRegistry {
    /// <summary>
    ///     All button registrations. This is the single source of truth for button configuration.
    /// </summary>
    private static readonly List<IButtonRegistration> Registrations = new() {
        Register(new ButtonRegistration<CmdPeToolsHome> {
            Text = "Home",
            SmallImage = "monitor-down16.png",
            LargeImage = "monitor-down32.png",
            ToolTip = "Open the Pe.Tools product directory in your browser.",
            Container = new ButtonContainer.Panel("Pe.Tools")
        }),
        Register(new ButtonRegistration<CmdPea> {
            Text = "Pea",
            SmallImage = "square-terminal16.png",
            LargeImage = "square-terminal32.png",
#if REVIT2025_OR_GREATER
            ToolTip = "Open Pea in your browser. Choose the target there; this entry does not resume existing Work.",
#else
            ToolTip = "Open Pea in your browser and choose the Revit model to work on. Embedded toolbar Pages and the Pages pane require Revit 2025 or later.",
#endif
            Container = new ButtonContainer.Panel("Pea")
        }),
        Register(new ButtonRegistration<CmdFamilyAudit> {
            Text = "Project Families",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Open the Family Foundry project-family audit in your browser. Choose the exact project there.",
            Container = new ButtonContainer.Panel("Family Foundry")
        }),
        Register(new ButtonRegistration<CmdTakeoffsWeb> {
            Text = "Takeoffs",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Open Takeoffs in your browser. Choose the exact project or saved capture there.",
            Container = new ButtonContainer.Panel("Takeoffs")
        }),
        Register(new ButtonRegistration<CmdPodsWeb> {
            Text = "Pods",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Open the Pod library in your browser.",
            Container = new ButtonContainer.Panel("Pods")
        }),
        Register(new ButtonRegistration<CmdScheduleManager> {
            Text = "Schedule Manager Creator",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Create individual schedules or batches from a profile.",
            Container = new ButtonContainer.PullDown("Native Schedules", "Schedules")
        }),
        Register(new ButtonRegistration<CmdScheduleManagerSerialize> {
            Text = "Schedule Capture",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Capture a schedule definition as a new spec in a pod.",
            Container = new ButtonContainer.PullDown("Native Schedules", "Schedules")
        }),
        Register(new ButtonRegistration<CmdFFManager> {
            Text = "FF Manager Creator",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Manage families in a variety of ways from the Family Foundry.",
            Container = new ButtonContainer.PullDown("Native Family Foundry", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdFFMigrator> {
            Text = "FF Migrator",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Process families in a variety of ways from the Family Foundry.",
            Container = new ButtonContainer.PullDown("Native Family Foundry", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdPltCommands> {
            Text = "Cmd Palette",
            SmallImage = "square-terminal16.png",
            LargeImage = "square-terminal32.png",
            ToolTip =
                "Search and execute Revit commands quickly without looking through Revit's tabs, ribbons, and panels. Not all commands are guaranteed to run.",
            Container = new ButtonContainer.Panel("Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltViews> {
            Text = "All",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Search and open all views, schedules, and sheets in the current document.",
            Container = new ButtonContainer.Split("Project Palette", "Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltViewsOnly> {
            Text = "Views",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Search and open views in the current document.",
            Container = new ButtonContainer.Split("Project Palette", "Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltSchedules> {
            Text = "Schedules",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Search and open schedules in the current document.",
            Container = new ButtonContainer.Split("Project Palette", "Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltSheets> {
            Text = "Sheets",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Search and open sheets in the current document.",
            Container = new ButtonContainer.Split("Project Palette", "Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltMruViews> {
            Text = "MRU Views",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Open recently visited views in MRU (Most Recently Used) order.",
            Container = new ButtonContainer.Panel("Revit Tools")
        }),
        Register(new ButtonRegistration<CmdPltFamilies> {
            Text = "Families",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Browse families in the current document.",
            Container = new ButtonContainer.Split("Family Palette", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdPltFamilyTypes> {
            Text = "Types",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Browse family types in the current document.",
            Container = new ButtonContainer.Split("Family Palette", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdPltFamilyInstances> {
            Text = "Instances",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Select and zoom to placed instances; shows family elements in family documents.",
            Container = new ButtonContainer.Split("Family Palette", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdPltFamilyElements> {
            Text = "Family Elements",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Select and zoom to elements in the current document: family elements in family docs, placed instances in projects.",
            Container = new ButtonContainer.PullDown("Native Family Foundry", "Family Foundry")
        }),
        Register(new ButtonRegistration<CmdTapMaker> {
            Text = "Tap Maker",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip =
                "Add a (default) 6\" tap to a clicked point on a duct face. Works in all views and on both round/rectangular ducts.",
            LongDescription = """
                              Add a (default) 6" tap to a clicked point on a duct face. Works in all views and on both round/rectangular ducts.
                              Automatic click-point adjustments will prevent overlaps (with other taps) and overhangs (over face edges).
                              Automatic size adjustments will size down a duct until it fits on a duct face.

                              In the event an easy location or size adjustment is not found, no tap will be placed.
                              """,
            Container = new ButtonContainer.Panel("Revit Tools")
        }),
        Register(new ButtonRegistration<CmdCloseModel> {
            Text = "Close Model",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Close the active model after seeing what you hold in it: unsaved, saved but not synced, and owned.",
            Container = new ButtonContainer.Panel("Revit Tools")
        }),
        Register(new ButtonRegistration<CmdApsAuth> {
            Text = "Autodesk Sign-in",
            SmallImage = "id-card16.png",
            LargeImage = "id-card32.png",
            ToolTip =
                "Check the Autodesk sign-in already active in Revit.",
            Container = new ButtonContainer.PullDown("Accounts / Connection", "Setup")
        }),
        Register(new ButtonRegistration<CmdCacheParametersService> {
            Text = "Cache Params Svc",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Cache the parameters service data for use in the Family Foundry command.",
            Container = new ButtonContainer.PullDown("Preview / Admin", "Setup")
        }),
        Register(new ButtonRegistration<CmdAutoTag> {
            Text = "AutoTag",
            SmallImage = "Red_16.png",
            LargeImage = "Red_32.png",
            ToolTip = "Manage AutoTag - automatically tag elements when placed based on configured rules.",
            LongDescription = """
                              AutoTag automatically tags elements when they are placed in the model.

                              Features:
                              - Initialize/configure AutoTag settings for the document
                              - Enable/disable automatic tagging
                              - Catch-up tag all untagged elements
                              - Edit settings via JSON with schema autocomplete
                              - View full configuration details

                              Settings are stored in the document using Extensible Storage.
                              """,
            Container = new ButtonContainer.Panel("Revit Tools")
        }),
#if REVIT2025_OR_GREATER
        Register(new ButtonRegistration<CmdFocusFirmToolbar> {
            Text = "Focus Firm toolbar",
            Container = new ButtonContainer.Stack("Toolbar focus")
        }),
        Register(new ButtonRegistration<CmdFocusProjectToolbar> {
            Text = "Focus Project toolbar",
            Container = new ButtonContainer.Stack("Toolbar focus")
        }),
        Register(new ButtonRegistration<CmdFocusMineToolbar> {
            Text = "Focus Mine toolbar",
            Container = new ButtonContainer.Stack("Toolbar focus")
        }),
#endif
        Register(new ButtonRegistration<CmdPeTools> {
            Text = "Connection / Setup",
            SmallImage = "monitor-down16.png",
            LargeImage = "monitor-down32.png",
            ToolTip = "Manually connect or disconnect this Revit session from the external host.",
            LongDescription = """
                              The external Pe Tools frontend runs out of process.

                              Use this command to:
                              - connect this Revit session to the manually launched host
                              - disconnect when you want zero bridge activity
                              - open the browser-based Pe Tools frontend
                              """,
            Container = new ButtonContainer.PullDown("Accounts / Connection", "Setup")
        })
    };

    /// <summary>
    ///     Helper method to create a registration entry. Improves readability in the registry definition.
    /// </summary>
    private static IButtonRegistration Register<TCommand>(ButtonRegistration<TCommand> registration)
        where TCommand : IExternalCommand, new() => registration;

    /// <summary>
    ///     Builds the entire ribbon from the registry definitions.
    ///     Every button points at the target the context's binder hands back: the real command
    ///     type in the dev lane, a stable loader slot in the installed lane.
    /// </summary>
    public static void BuildRibbon(PePayloadContext context, string tabName) {
        var panels = new Dictionary<string, RibbonPanel>();
        var pulldowns = new Dictionary<string, PulldownButton>();
        var splitButtons = new Dictionary<string, SplitButton>();

        // Extract unique panel names in order of first appearance
        var panelNames = Registrations
            .Select(r => r.Container switch {
                ButtonContainer.Panel p => p.PanelName,
                ButtonContainer.PullDown pd => pd.PanelName,
                ButtonContainer.Split s => s.PanelName,
                ButtonContainer.Stack s => s.PanelName,
                _ => null
            })
            .OfType<string>()
            .Distinct()
            .ToList();

        // Create all panels upfront
        foreach (var panelName in panelNames)
            panels[panelName] = context.Application.CreatePanel(panelName, tabName);

        // Create all buttons in registration order
        var stacks = new HashSet<ButtonContainer.Stack>();
        foreach (var registration in Registrations) {
            if (registration.Container is not ButtonContainer.Stack stack) {
                _ = registration.CreateButton(context.Commands, panels, pulldowns, splitButtons);
                continue;
            }
            if (!stacks.Add(stack)) continue;
            var group = Registrations.Where(entry => entry.Container == stack).ToArray();
            var data = group.Select(entry => entry.CreateData(context.Commands)).ToArray();
            var buttons = data.Length switch {
                2 => panels[stack.PanelName].AddStackedItems(data[0], data[1]),
                3 => panels[stack.PanelName].AddStackedItems(data[0], data[1], data[2]),
                _ => throw new InvalidOperationException($"Stack '{stack.PanelName}' needs two or three buttons.")
            };
            for (var index = 0; index < group.Length; index++)
                group[index].HydrateButtonMetadata((PushButton)buttons[index]);
        }
    }

    /// <summary>
    ///     Container discriminated union representing where a button should be placed.
    /// </summary>
    public abstract record ButtonContainer {
        /// <summary>
        ///     Button should be added directly to a ribbon panel.
        /// </summary>
        public sealed record Panel(string PanelName) : ButtonContainer;

        /// <summary>
        ///     Button should be added to a pulldown button within a panel.
        /// </summary>
        public sealed record PullDown(string PullDownName, string PanelName) : ButtonContainer;

        /// <summary>
        ///     Button should be added to a split button within a panel.
        /// </summary>
        public sealed record Split(string SplitName, string PanelName) : ButtonContainer;

        public sealed record Stack(string PanelName) : ButtonContainer;
    }

    /// <summary>
    ///     Non-generic interface for button registrations to allow heterogeneous collections.
    /// </summary>
    private interface IButtonRegistration {
        ButtonContainer Container { get; }

        PeCommandTarget Bind(IPeCommandBinder binder);
        PushButtonData CreateData(IPeCommandBinder binder);
        void HydrateButtonMetadata(PushButton button);

        PushButton CreateButton(IPeCommandBinder binder,
            Dictionary<string, RibbonPanel> panels,
            Dictionary<string, PulldownButton> pulldowns,
            Dictionary<string, SplitButton> splitButtons);
    }

    /// <summary>
    ///     Strongly-typed button registration that includes command type, display metadata, and container.
    /// </summary>
    private sealed record ButtonRegistration<TCommand> : IButtonRegistration where TCommand : IExternalCommand, new() {
        public string Text { get; init; } = string.Empty;
        public string SmallImage { get; init; } = string.Empty;
        public string LargeImage { get; init; } = string.Empty;
        public string ToolTip { get; init; } = string.Empty;
        public string? LongDescription { get; init; }
        public ButtonContainer Container { get; init; } = new ButtonContainer.Panel(string.Empty);

        public PeCommandTarget Bind(IPeCommandBinder binder) =>
            binder.Bind(typeof(TCommand).FullName!, typeof(TCommand));

        public PushButtonData CreateData(IPeCommandBinder binder) {
            var target = this.Bind(binder);
            return new PushButtonData(typeof(TCommand).FullName, this.Text, target.AssemblyPath, target.ClassName);
        }

        public PushButton CreateButton(
            IPeCommandBinder binder,
            Dictionary<string, RibbonPanel> panels,
            Dictionary<string, PulldownButton> pulldowns,
            Dictionary<string, SplitButton> splitButtons) {
            var data = this.CreateData(binder);

            var button = this.Container switch {
                ButtonContainer.Panel panel => this.CreatePanelButton(panels, panel, data),
                ButtonContainer.PullDown pullDown => this.CreatePullDownButton(panels, pulldowns, pullDown, data),
                ButtonContainer.Split split => this.CreateSplitButton(panels, splitButtons, split, data),
                _ => throw new InvalidOperationException($"Unknown container type: {this.Container.GetType().Name}")
            };

            this.HydrateButtonMetadata(button);
            return button;
        }

        private PushButton CreatePanelButton(
            Dictionary<string, RibbonPanel> panels,
            ButtonContainer.Panel panelContainer,
            PushButtonData data) {
            if (!panels.TryGetValue(panelContainer.PanelName, out var panel)) {
                throw new InvalidOperationException(
                    $"Panel '{panelContainer.PanelName}' not found. Ensure panels are created before buttons.");
            }

            return (PushButton)panel.AddItem(data);
        }

        private PushButton CreatePullDownButton(
            Dictionary<string, RibbonPanel> panels,
            Dictionary<string, PulldownButton> pulldowns,
            ButtonContainer.PullDown pullDownContainer,
            PushButtonData data) {
            var key = $"{pullDownContainer.PanelName}.{pullDownContainer.PullDownName}";

            if (!pulldowns.TryGetValue(key, out var pulldown)) {
                if (!panels.TryGetValue(pullDownContainer.PanelName, out var panel)) {
                    throw new InvalidOperationException(
                        $"Panel '{pullDownContainer.PanelName}' not found for pulldown '{pullDownContainer.PullDownName}'.");
                }

                // Two-arg overload: the single-arg one generates a GUID internal name, and the
                // internal name is the container segment in child command ids — the palette
                // parses it back out as the group prefix ("General: APS Auth").
                pulldown = panel.AddPullDownButton(pullDownContainer.PullDownName, pullDownContainer.PullDownName);
                pulldowns[key] = pulldown;
            }

            return pulldown.AddPushButton(data);
        }

        private PushButton CreateSplitButton(
            Dictionary<string, RibbonPanel> panels,
            Dictionary<string, SplitButton> splitButtons,
            ButtonContainer.Split splitContainer,
            PushButtonData data) {
            var key = $"{splitContainer.PanelName}.{splitContainer.SplitName}";

            if (!splitButtons.TryGetValue(key, out var splitButton)) {
                if (!panels.TryGetValue(splitContainer.PanelName, out var panel)) {
                    throw new InvalidOperationException(
                        $"Panel '{splitContainer.PanelName}' not found for split button '{splitContainer.SplitName}'.");
                }

                // Two-arg overload for the same reason as AddPullDownButton above.
                splitButton = panel.AddSplitButton(splitContainer.SplitName, splitContainer.SplitName);
                splitButtons[key] = splitButton;
            }

            return splitButton.AddPushButton(data);
        }

        public void HydrateButtonMetadata(PushButton button) {
            if (!string.IsNullOrEmpty(this.SmallImage)) _ = button.SetImage(ValidateImageUri(this.SmallImage));
            if (!string.IsNullOrEmpty(this.LargeImage)) _ = button.SetLargeImage(ValidateImageUri(this.LargeImage));
            if (!string.IsNullOrEmpty(this.ToolTip)) _ = button.SetToolTip(this.ToolTip);

            if (!string.IsNullOrEmpty(this.LongDescription))
                _ = button.SetLongDescription(this.LongDescription);
        }

        private static string ValidateImageUri(string fileName) =>
            new Uri($"pack://application:,,,/Pe.App;component/resources/{fileName.ToLowerInvariant()}",
                UriKind.Absolute).ToString();
    }
}
