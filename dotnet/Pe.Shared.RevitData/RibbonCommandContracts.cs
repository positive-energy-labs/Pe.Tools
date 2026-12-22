using System.ComponentModel;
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

[Description("Revit accepted the command into its post queue.")]
public sealed record RibbonCommandPostData(string CommandId);
