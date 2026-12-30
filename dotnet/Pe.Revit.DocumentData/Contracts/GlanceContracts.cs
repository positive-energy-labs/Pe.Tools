using System.ComponentModel;
namespace Pe.Shared.RevitData;


public sealed record GlanceLevelEntry(
    string Name,
    double ElevationFeet
);

[Description(
    "Sheet-number first-letter series counts (M/E/P/...). Discipline is not a\n" +
    "document fact the Revit API exposes; these are the inference inputs, and any\n" +
    "discipline claim derived from them must be labeled inferred.\n            ")]
public sealed record GlanceSheetSeriesEntry(
    string Prefix,
    int SheetCount
);

public sealed record GlanceCategoryFamilyCount(
    string CategoryName,
    int FamilyCount
);

[Description(
    "One bounded \"what is on the user's screen, and can pea trust it\" packet:\n" +
    "active-view identity, observed view state, visible composition (counts only),\n" +
    "and the trust strip (confidence warnings / API limitations / not-inspected)\n" +
    "quoted verbatim. Promoted from the client-side glance.attention prototype.\n            ")]
public sealed record GlanceAttentionData(
    string ObservedAtUtc,
    RevitAgentActiveViewContext? ActiveView,
    RevitAgentObservedViewState? ViewState,
    int TotalVisibleElementCount,
    List<RevitAgentVisibleCategorySummary> VisibleCategories,
    List<string> ConfidenceWarnings,
    List<string> ApiLimitations,
    List<string> NotInspected,
    List<RevitDataIssue> Issues
);

public sealed record GlanceModelData(
    string ObservedAtUtc,
    RevitDocumentSummary Document,
    RevitAgentBrowserSummary ProjectTotals,
    List<GlanceLevelEntry> Levels,
    List<GlanceSheetSeriesEntry> SheetNumberSeries,
    LoadedFamiliesCatalogSummary Families,
    List<GlanceCategoryFamilyCount> FamiliesByCategory,
    ProjectParameterBindingsSummary Bindings,
    List<RevitDataIssue> Issues
);
