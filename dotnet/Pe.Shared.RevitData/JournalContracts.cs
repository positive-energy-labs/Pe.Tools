using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description("Request for revit.context.journal: read the tail of the journal Revit is recording for this session.")]
public record RevitJournalTailRequest(
    [property: Description("Most rows to answer. Default 200, capped at 2000.")]
    int? MaxLines = null,
    [property: Description("0-based index of the last line already seen; answers the rows after it, oldest first, so a page can poll. Omit for the newest rows.")]
    int? AfterLine = null,
    [property: Description("Keep only these kinds: command, dialog, error, transaction, other. Omit for every kind.")]
    List<string>? Kinds = null
);

[Description("One journal line Revit wrote.")]
public record RevitJournalRow(
    [property: Description("0-based index of the line in the journal file; pass as afterLine to read past it.")]
    int Line,
    [property: Description("The journal timestamp on this line (its `dd-MMM-yyyy HH:mm:ss.fff` text) when it has one, else null.")]
    string? At,
    [property: Description("command, dialog, error, transaction, or other, by the line's prefix.")]
    string Kind,
    [property: Description("The line, trimmed.")]
    string Text
);

[Description("What revit.context.journal read.")]
public record RevitJournalTailData(
    [property: Description("The journal file Revit is recording to.")]
    string Path,
    [property: Description("Lines in the file at read time; the newest index is TotalLines - 1.")]
    int TotalLines,
    [property: Description("The matching lines, oldest first, blank lines dropped.")]
    List<RevitJournalRow> Rows
);

[Description("One warning the document holds, as Revit's Review Warnings dialog lists it.")]
public record RevitWarningRow(
    [property: Description("Revit's severity name: Warning, Error, or DocumentCorruption.")]
    string Severity,
    [property: Description("The warning text.")]
    string Description,
    [property: Description("Ids of the elements the warning is about.")]
    List<long> ElementIds,
    [property: Description("Ids of elements Revit lists alongside, such as the other side of a join or overlap.")]
    List<long> AdditionalElementIds
);

[Description("What revit.catalog.warnings read.")]
public record RevitWarningsListData(
    [property: Description("How many warnings the document holds.")]
    int Count,
    [property: Description("Every warning, in the order Revit reports them.")]
    List<RevitWarningRow> Rows
);
