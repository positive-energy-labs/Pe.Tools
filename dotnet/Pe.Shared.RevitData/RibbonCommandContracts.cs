using System.ComponentModel.DataAnnotations;

namespace Pe.Shared.RevitData;

public sealed record RibbonCommandListRequest(
    [property: Range(1, 10000)] int MaxRows = 2000
);

public sealed record RibbonCommandListData(
    IReadOnlyList<RibbonCommandRow> Rows,
    RevitDataResultPage Page
);

public sealed record RibbonCommandRow(
    string Id,
    string Title,
    string? Path,
    string? Shortcut,
    bool CanPost,
    string? IconPngBase64
);

public sealed record RibbonCommandPostRequest(string CommandId);

/// <summary>Revit accepted the command into its post queue.</summary>
public sealed record RibbonCommandPostData(string CommandId);

/// <summary>
///     Request for revit.apply.command.execute. Provide SearchText to discover commands
///     (no execution), or CommandId to post a command — the same discovery and PostCommand
///     machinery as the command palette.
/// </summary>
public record RibbonCommandExecuteRequest(
    string? CommandId = null,
    string? SearchText = null,
    int MaxMatches = 20
);

public record RibbonCommandInfo(
    string Id,
    string Name,
    string? Paths,
    string? Shortcut,
    bool CanExecute
);

public record RibbonCommandExecuteData(
    bool Posted,
    RibbonCommandInfo? Executed,
    List<RibbonCommandInfo> Matches,
    string? Message
);
