namespace Pe.Revit.Global.Lib;

/// <summary>
///     Immutable reference to either an internal PostableCommand or an external command id.
/// </summary>
public readonly record struct CommandRef {
    private readonly string? _external;
    private readonly PostableCommand? _internal;
    private CommandRef(PostableCommand i) => this._internal = i;
    private CommandRef(string e) => this._external = e;

    public string Value => this._internal?.ToString() ?? this._external ?? string.Empty;

    public static implicit operator CommandRef(PostableCommand i) => new(i);
    public static implicit operator CommandRef(string e) => new(e);

    public Result<RevitCommandId> GetCommandId() {
        RevitCommandId id;
        if (this._internal.HasValue) {
            id = RevitCommandId.LookupPostableCommandId(this._internal.Value);
            return id is null
                ? new InvalidOperationException($"CommandId is null for internal command ({this._internal})")
                : id;
        }

        if (string.IsNullOrEmpty(this._external)) return new ArgumentNullException(nameof(this._external));
        id = RevitCommandId.LookupCommandId(this._external);
        return id is null
            ? new InvalidOperationException($"CommandId is null for external command ({this._external})")
            : id;
    }

    /// <summary>Resolves the command only when Revit currently accepts it for posting.</summary>
    public Result<RevitCommandId> GetPostableCommandId(UIApplication uiApp) {
        var (id, idErr) = this.GetCommandId();
        if (idErr is not null)
            return idErr;

        return id is not null && Commands.CanPost(uiApp, id)
            ? id
            : new InvalidOperationException("The command is currently unavailable in Revit.");
    }
}

/// <summary> Service for executing PostableCommand items in Revit </summary>
public class Commands {
    // Only Autodesk's postable IDs enter the host catalog. This also excludes Pe and other add-ins.
    private static readonly Lazy<Dictionary<string, bool>> BuiltInIds = new(() =>
        ((PostableCommand[])Enum.GetValues(typeof(PostableCommand)))
            .Select(command => (Command: command, Id: RevitCommandId.LookupPostableCommandId(command)?.Name))
            .Where(item => !string.IsNullOrEmpty(item.Id))
            .GroupBy(item => item.Id!, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.Any(item => IsHeldRibbonCommand(item.Command)),
                StringComparer.Ordinal));

    // File replacement, discard, and worksharing commands stay in the person's Revit UI (ADRs 0038 and 0052).
    private static bool IsHeldRibbonCommand(PostableCommand command) => command is
        PostableCommand.SynchronizeNow or PostableCommand.SynchronizeAndModifySettings or
        PostableCommand.Close or PostableCommand.ExitRevit or
        PostableCommand.Save or PostableCommand.SaveAsCloudModel or PostableCommand.SaveAsProject or
        PostableCommand.SaveAsFamily or PostableCommand.SaveAsTemplate or
        PostableCommand.SaveAsLibraryFamily or PostableCommand.SaveAsLibraryGroup or
        PostableCommand.SaveAsLibraryView or
        PostableCommand.RestoreBackup or PostableCommand.RepairCentralModel or PostableCommand.ReloadLatest or
        PostableCommand.RelinquishAllMine or PostableCommand.CollaborateInCloud or
        PostableCommand.LoadFamilyIntoProjectAndClose or PostableCommand.LoadRebarShapeIntoProjectAndClose;

    internal static bool TryGetBuiltinRibbonCommand(string id, out bool held) =>
        BuiltInIds.Value.TryGetValue(id, out held);

    internal static bool CanPost(UIApplication uiApp, RevitCommandId id) {
        try {
            return uiApp.CanPostCommand(id);
        } catch (Autodesk.Revit.Exceptions.ArgumentException) {
            return false;
        } catch (Autodesk.Revit.Exceptions.InvalidOperationException) {
            return false;
        }
    }

    /// <summary> Executes the specified command. </summary>
    public static Result<bool> Execute(UIApplication uiApp, CommandRef command) {
        var (validId, validIdErr) = command.GetPostableCommandId(uiApp);
        if (validIdErr is not null) return validIdErr;
        if (validId is null)
            return new InvalidOperationException($"Command cannot be executed at this time ({command})");
        return Post(uiApp, validId);
    }

    internal static Result<bool> Post(UIApplication uiApp, RevitCommandId id) {
        try {
            uiApp.PostCommand(id);
            return true;
        } catch (Exception ex) {
            return new InvalidOperationException($"Revit could not post '{id.Name}'.", ex);
        }
    }

    /// <summary> Checks if a command is available for execution. </summary>
    public static bool IsAvailable(UIApplication uiApp, CommandRef command) {
        var (id, error) = command.GetCommandId();
        return error is null && id is not null && CanPost(uiApp, id);
    }
}

