namespace Pe.Revit.Global.Lib;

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

    public Result<RevitCommandId> GetPostableCommandId(UIApplication uiApp) {
        var (id, idErr) = this.GetCommandId();
        if (idErr is not null)
            return idErr;

        return id is not null && Commands.CanPost(uiApp, id)
            ? id
            : new InvalidOperationException("The command is currently unavailable in Revit.");
    }
}

public class Commands {
    private static readonly Lazy<Dictionary<string, bool>> BuiltInIds = new(() =>
        ((PostableCommand[])Enum.GetValues(typeof(PostableCommand)))
            .Select(command => (Command: command, Id: RevitCommandId.LookupPostableCommandId(command)?.Name))
            .Where(item => !string.IsNullOrEmpty(item.Id))
            .GroupBy(item => item.Id!, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.Any(item => IsHeldRibbonCommand(item.Command)),
                StringComparer.Ordinal));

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

    public static bool IsAvailable(UIApplication uiApp, CommandRef command) {
        var (id, error) = command.GetCommandId();
        return error is null && id is not null && CanPost(uiApp, id);
    }
}

