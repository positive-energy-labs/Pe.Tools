using Pe.Revit.DocumentData.Schedules;
using Pe.Shared.RevitData;
using Serilog;
using System.Diagnostics;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.DocumentData.AgentContext;

public static class RevitAgentContextCollector {
    private static readonly StringComparer IgnoreCase = StringComparer.OrdinalIgnoreCase;
    private const int ActiveViewReferenceScanLimit = 1000;
    private const int DocumentFamilyReferenceScanLimit = 500;

    private sealed record VisibleContextView(
        View View,
        List<RevitAgentContextProvenance> Provenance
    );

    private sealed record VisibleElementEntry(
        Element Element,
        VisibleContextView VisibleView
    );

    private sealed record VisibleCategoryCollectorFilter(
        HashSet<string> RequestedNames,
        List<ElementId> CategoryIds,
        int DocumentCategoryCount
    );

    public static RevitAgentContextSummaryData CollectSummary(
        Document document,
        RevitDocumentSummary summary,
        RevitDocumentSessionContextData documents,
        View? activeView,
        IReadOnlyCollection<ElementId>? currentSelection
    ) => new(
        summary,
        documents,
        activeView == null ? null : CreateActiveViewContext(document, activeView),
        CreateSelectionContext(document, currentSelection, 12),
        CreateBrowserSummary(document),
        activeView == null ? [] : CollectVisibleCategories(document, activeView, 8, [], [], 0)
    );

    public static RevitAgentVisibleContextData CollectVisibleContext(
        Document document,
        View? activeView,
        RevitAgentVisibleContextRequest request
    ) {
        var issues = new List<RevitDataIssue>();
        var maxCategories = BoundRequestedCount(
            request.MaxCategories,
            fallback: 12,
            1,
            50,
            nameof(RevitAgentVisibleContextRequest),
            nameof(RevitAgentVisibleContextRequest.MaxCategories),
            issues
        );
        var maxSampleElements = BoundRequestedCount(
            request.MaxSampleElementsPerCategory,
            fallback: 0,
            0,
            12,
            nameof(RevitAgentVisibleContextRequest),
            nameof(RevitAgentVisibleContextRequest.MaxSampleElementsPerCategory),
            issues
        );
        var returnHandlesOnly = request.ReturnElementHandlesOnly || request.Projection == RevitAgentVisibleProjection.Handles;
        var returnSamples = request.Projection == RevitAgentVisibleProjection.Samples;
        var maxElementHandles = BoundRequestedCount(
            request.MaxElementHandlesPerCategory,
            fallback: 0,
            0,
            1000,
            nameof(RevitAgentVisibleContextRequest),
            nameof(RevitAgentVisibleContextRequest.MaxElementHandlesPerCategory),
            issues
        );
        if (returnHandlesOnly && maxElementHandles == 0)
            maxElementHandles = 1000;
        if (!returnSamples)
            maxSampleElements = 0;
        var maxViews = BoundRequestedCount(
            request.MaxViews,
            fallback: 10,
            1,
            25,
            nameof(RevitAgentVisibleContextRequest),
            nameof(RevitAgentVisibleContextRequest.MaxViews),
            issues
        );
        var visibleViews = ResolveVisibleContextViews(document, activeView, request, maxViews, issues);
        if (visibleViews.Count == 0) {
            return new RevitAgentVisibleContextData(
                activeView == null ? null : CreateHandle(document, activeView, RevitAgentContextHandleKind.View, activeView.Title),
                0,
                [],
                issues,
                []
            );
        }

        var categoryFilter = CreateVisibleCategoryCollectorFilter(document, request.CategoryNames ?? []);
        var visibleEntries = CollectVisibleEntries(document, visibleViews, categoryFilter, issues);
        var categories = CreateVisibleCategories(
            document,
            visibleEntries,
            visibleViews,
            maxCategories,
            issues,
            request.CategoryNames ?? [],
            returnHandlesOnly ? maxElementHandles : Math.Max(maxSampleElements, maxElementHandles),
            returnHandlesOnly
        );
        var viewSummaries = CreateVisibleViewSummaries(document, visibleViews, visibleEntries);
        return new RevitAgentVisibleContextData(
            activeView == null ? null : CreateHandle(document, activeView, RevitAgentContextHandleKind.View, activeView.Title),
            categories.Sum(category => category.ElementCount),
            categories,
            issues,
            viewSummaries
        );
    }

    public static RevitAgentViewRenderingStateData CollectViewRenderingState(
        Document document,
        View? activeView,
        RevitAgentViewRenderingStateRequest request
    ) {
        var issues = new List<RevitDataIssue>();
        const string requestTypeName = nameof(RevitAgentViewRenderingStateRequest);
        var maxViews = BoundRequestedCount(request.MaxViews, fallback: 6, 1, 12, requestTypeName, nameof(RevitAgentViewRenderingStateRequest.MaxViews), issues);
        var maxFilters = BoundRequestedCount(request.MaxFiltersPerView, fallback: 60, 0, 100, requestTypeName, nameof(RevitAgentViewRenderingStateRequest.MaxFiltersPerView), issues);
        var maxHiddenCategories = BoundRequestedCount(request.MaxHiddenCategoriesPerView, fallback: 40, 0, 100, requestTypeName, nameof(RevitAgentViewRenderingStateRequest.MaxHiddenCategoriesPerView), issues);
        var maxLinks = BoundRequestedCount(request.MaxLinksPerView, fallback: 25, 0, 50, requestTypeName, nameof(RevitAgentViewRenderingStateRequest.MaxLinksPerView), issues);
        var maxWorksets = BoundRequestedCount(request.MaxWorksetsPerView, fallback: 40, 0, 100, requestTypeName, nameof(RevitAgentViewRenderingStateRequest.MaxWorksetsPerView), issues);
        var visibleRequest = new RevitAgentVisibleContextRequest(
            Scope: request.Scope == RevitAgentViewRenderingScope.ActiveView
                ? RevitAgentVisibleContextScope.ActiveViewVisible
                : RevitAgentVisibleContextScope.ViewReferences,
            ViewIds: request.ViewIds,
            ViewUniqueIds: request.ViewUniqueIds,
            MaxViews: maxViews
        );
        var visibleViews = ResolveVisibleContextViews(document, activeView, visibleRequest, maxViews, issues);
        var observedState = visibleViews
            .Select(visibleView => CreateObservedViewState(document, visibleView, maxFilters, maxHiddenCategories, maxLinks, maxWorksets, issues))
            .ToList();

        var activeViewHandle = activeView == null
            ? null
            : CreateHandle(document, activeView, RevitAgentContextHandleKind.View, activeView.Title);
        return new RevitAgentViewRenderingStateData(
            activeViewHandle,
            observedState,
            [
                "Per-element hidden state and per-element graphic overrides are not exhaustively enumerated; inspect a named/selected element when that is the suspected cause.",
                "Pixel-level clipping/occlusion, line styles, fill patterns, transparency, depth sorting, and screen display artifacts are not proven by this packet.",
                "View template parameter-control ownership is not expanded; template name is reported as a likely control surface.",
                "Linked-model internal category/filter/element visibility is not inspected inside the linked document.",
                "Design option, room/space containment, tag/symbol annotation placement, and schedule-only visibility rules are outside this view-state packet."
            ],
            [
                "FilteredElementCollector(document, viewId) reports candidate drawn elements and may include elements outside crop/region effects; it is not a pixel renderer.",
                "Revit API category visibility checks report direct category hidden state only; other mechanisms such as filters, individual hides, phases, worksets, and links can still affect visibility.",
                "The first view-scoped collector after display changes can trigger Revit geometry rebuild work and may be slower than later reads."
            ],
            CreateConfidenceWarnings(observedState),
            [
                "If a specific element is missing, resolve or select that element and inspect its category, workset, phase, design option, owner view, and per-view hidden/override state.",
                "If comparing two views, compare the returned template, phase/filter, discipline/detail/display style, crop/section box, view range, filters, links, and workset deltas before naming a cause.",
                "If a linked model is involved, inspect link graphics mode plus the linked document/view named by LinkedViewName where available."
            ],
            issues
        );
    }

    private static RevitAgentObservedViewState CreateObservedViewState(
        Document document,
        VisibleContextView visibleView,
        int maxFilters,
        int maxHiddenCategories,
        int maxLinks,
        int maxWorksets,
        List<RevitDataIssue> issues
    ) {
        var view = visibleView.View;
        var title = view.Title;
        return new RevitAgentObservedViewState(
            CreateHandle(document, view, RevitAgentContextHandleKind.View, title),
            view.ViewType.ToString(),
            title,
            view.Scale,
            view.GenLevel?.Name,
            TryRead(() => view.Discipline.ToString()),
            TryRead(() => view.DetailLevel.ToString()),
            TryRead(() => view.DisplayStyle.ToString()),
            TryReadPhaseName(document, view),
            TryReadViewParameterElementName(document, view, BuiltInParameter.VIEW_PHASE_FILTER),
            TryReadViewTemplateName(document, view),
            view.IsTemplate,
            view.CanBePrinted,
            TryRead(() => view.AreGraphicsOverridesAllowed()),
            TryRead(() => view.CropBoxActive),
            TryRead(() => view.CropBoxVisible),
            TryReadScopeBoxName(document, view),
            TryRead(() => view.IsTemporaryHideIsolateActive()),
            TryRead(() => view.PartsVisibility == PartsVisibility.ShowOriginalOnly),
            CreatePlanViewRangeState(document, view),
            CreateView3DState(view),
            CountCandidateVisibleElements(document, view, issues),
            CountViewOwnedElements(document, view, issues),
            CreateFilterStates(document, view, maxFilters, issues),
            CreateHiddenCategoryStates(document, view, maxHiddenCategories, issues),
            CreateLinkStates(document, view, maxLinks, issues),
            CreateWorksetStates(document, view, maxWorksets, issues),
            visibleView.Provenance
        );
    }

    private static RevitAgentPlanViewRangeState? CreatePlanViewRangeState(Document document, View view) {
        if (view is not ViewPlan plan)
            return null;
        return TryRead(() => {
            var range = plan.GetViewRange();
            return new RevitAgentPlanViewRangeState(
                GetPlanViewRangeLevelName(document, range, PlanViewPlane.TopClipPlane),
                TryRead(() => range.GetOffset(PlanViewPlane.TopClipPlane)),
                GetPlanViewRangeLevelName(document, range, PlanViewPlane.CutPlane),
                TryRead(() => range.GetOffset(PlanViewPlane.CutPlane)),
                GetPlanViewRangeLevelName(document, range, PlanViewPlane.BottomClipPlane),
                TryRead(() => range.GetOffset(PlanViewPlane.BottomClipPlane)),
                GetPlanViewRangeLevelName(document, range, PlanViewPlane.ViewDepthPlane),
                TryRead(() => range.GetOffset(PlanViewPlane.ViewDepthPlane))
            );
        });
    }

    private static RevitAgentView3DState? CreateView3DState(View view) => view is View3D view3D
        ? new RevitAgentView3DState(
            view3D.IsPerspective,
            TryRead(() => view3D.IsSectionBoxActive),
            TryRead(() => view3D.IsLocked),
            null
        )
        : null;

    private static List<RevitAgentViewFilterState> CreateFilterStates(Document document, View view, int maxFilters, List<RevitDataIssue> issues) {
        if (maxFilters == 0 || !(TryRead(() => view.AreGraphicsOverridesAllowed())))
            return [];
        var filterIds = TryRead(() => view.GetOrderedFilters().ToList()) ?? [];
        AddTruncationIssue(issues, "AgentContextViewFiltersTruncated", filterIds.Count, maxFilters, nameof(RevitAgentViewFilterState));
        return filterIds.Take(maxFilters)
            .Select(id => document.GetElement(id))
            .OfType<FilterElement>()
            .Select(filter => new RevitAgentViewFilterState(
                CreateHandle(document, filter, RevitAgentContextHandleKind.Element, filter.Name),
                TryRead(() => view.GetFilterVisibility(filter.Id)),
                filter is ParameterFilterElement parameterFilter ? TryRead(() => parameterFilter.GetCategories().Count) : null,
                filter is ParameterFilterElement parameterFilterElement ? TryRead(() => parameterFilterElement.GetElementFilter()?.GetType().Name) : null
            ))
            .ToList();
    }

    private static List<RevitAgentHiddenCategoryState> CreateHiddenCategoryStates(Document document, View view, int maxHiddenCategories, List<RevitDataIssue> issues) {
        if (maxHiddenCategories == 0)
            return [];
        var hidden = document.Settings.Categories
            .Cast<Category>()
            .Where(category => category?.Id != null)
            .Where(category => TryRead(() => view.GetCategoryHidden(category.Id)) == true)
            .OrderBy(category => category.Name, IgnoreCase)
            .ToList();
        AddTruncationIssue(issues, "AgentContextHiddenCategoriesTruncated", hidden.Count, maxHiddenCategories, nameof(RevitAgentHiddenCategoryState));
        return hidden.Take(maxHiddenCategories)
            .Select(category => new RevitAgentHiddenCategoryState(
                new RevitAgentContextHandle(RevitAgentContextHandleKind.Category, PeDocumentIdentity.KeyOf(document).Value, category.Id.Value(), null, category.Name),
                category.CategoryType.ToString()
            ))
            .ToList();
    }

    private static List<RevitAgentLinkRenderingState> CreateLinkStates(Document document, View view, int maxLinks, List<RevitDataIssue> issues) {
        if (maxLinks == 0)
            return [];
        var links = new FilteredElementCollector(document)
            .OfClass(typeof(RevitLinkInstance))
            .Cast<RevitLinkInstance>()
            .OrderBy(link => link.Name, IgnoreCase)
            .ToList();
        AddTruncationIssue(issues, "AgentContextLinksTruncated", links.Count, maxLinks, nameof(RevitAgentLinkRenderingState));
        return links.Take(maxLinks)
            .Select(link => CreateLinkState(document, view, link))
            .ToList();
    }

    private static RevitAgentLinkRenderingState CreateLinkState(Document document, View view, RevitLinkInstance link) {
        var typeId = link.GetTypeId();
#if REVIT2023
        return new RevitAgentLinkRenderingState(
            CreateHandle(document, link, RevitAgentContextHandleKind.Element, link.Name),
            TryRead(() => link.IsHidden(view)),
            TryRead(() => RevitLinkType.IsLoaded(document, typeId)),
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null
        );
#else
        using var overrides = TryRead(() => view.GetLinkOverrides(link.Id));
        var linkedViewId = overrides?.LinkedViewId;
#if REVIT2024
        return new RevitAgentLinkRenderingState(
            CreateHandle(document, link, RevitAgentContextHandleKind.Element, link.Name),
            TryRead(() => link.IsHidden(view)),
            TryRead(() => RevitLinkType.IsLoaded(document, typeId)),
            overrides?.LinkVisibilityType.ToString(),
            linkedViewId != null && linkedViewId != ElementId.InvalidElementId ? document.GetElement(linkedViewId)?.Name : null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null
        );
#else
        return new RevitAgentLinkRenderingState(
            CreateHandle(document, link, RevitAgentContextHandleKind.Element, link.Name),
            TryRead(() => link.IsHidden(view)),
            TryRead(() => RevitLinkType.IsLoaded(document, typeId)),
            overrides?.LinkVisibilityType.ToString(),
            linkedViewId != null && linkedViewId != ElementId.InvalidElementId ? document.GetElement(linkedViewId)?.Name : null,
            overrides?.ObjectStyles.ToString(),
            overrides?.ViewFilterType.ToString(),
            overrides?.ViewRange.ToString(),
            overrides?.NestedLinks.ToString(),
            TryReadLinkedElementName(document, overrides?.GetPhaseId()),
            TryReadLinkedElementName(document, overrides?.GetPhaseFilterId()),
            TryRead(() => overrides?.GetViewDetailLevel().ToString()),
            TryRead(() => overrides?.GetDiscipline().ToString())
        );
#endif
#endif
    }

    private static List<RevitAgentWorksetVisibilityState> CreateWorksetStates(Document document, View view, int maxWorksets, List<RevitDataIssue> issues) {
        if (maxWorksets == 0 || !document.IsWorkshared)
            return [];
        var worksets = new FilteredWorksetCollector(document)
            .OfKind(WorksetKind.UserWorkset)
            .OrderBy(workset => workset.Name, IgnoreCase)
            .ToList();
        AddTruncationIssue(issues, "AgentContextWorksetsTruncated", worksets.Count, maxWorksets, nameof(RevitAgentWorksetVisibilityState));
        return worksets.Take(maxWorksets)
            .Select(workset => new RevitAgentWorksetVisibilityState(
                workset.Name,
                workset.Id.IntegerValue,
                TryRead(() => view.GetWorksetVisibility(workset.Id).ToString()) ?? "Unresolved"
            ))
            .ToList();
    }

    private static int CountCandidateVisibleElements(Document document, View view, List<RevitDataIssue> issues) {
        try {
            return new FilteredElementCollector(document, view.Id)
                .WhereElementIsNotElementType()
                .Count();
        } catch (Exception ex) {
            issues.Add(new RevitDataIssue("AgentContextCandidateVisibleCollectorFailed", RevitDataIssueSeverity.Warning, ex.Message, TypeName: nameof(FilteredElementCollector)));
            return 0;
        }
    }

    private static int CountViewOwnedElements(Document document, View view, List<RevitDataIssue> issues) {
        try {
            return new FilteredElementCollector(document)
                .OwnedByView(view.Id)
                .WhereElementIsNotElementType()
                .Count();
        } catch (Exception ex) {
            issues.Add(new RevitDataIssue("AgentContextViewOwnedCollectorFailed", RevitDataIssueSeverity.Warning, ex.Message, TypeName: nameof(FilteredElementCollector)));
            return 0;
        }
    }

    private static List<string> CreateConfidenceWarnings(IReadOnlyList<RevitAgentObservedViewState> observedState) {
        var warnings = new List<string>();
        if (observedState.Count == 0)
            warnings.Add("No inspectable views were resolved, so no rendering state was observed.");
        if (observedState.Any(view => view.ViewTemplateName != null))
            warnings.Add("At least one view is template-driven; template-controlled settings may explain visible state but parameter ownership is not expanded here.");
        if (observedState.Any(view => view.TemporaryHideIsolateActive == true))
            warnings.Add("Temporary hide/isolate is active in at least one view; this can override normal visibility reasoning.");
        if (observedState.Any(view => view.Filters.Any(filter => filter.IsVisible == false)))
            warnings.Add("At least one applied view filter hides matching elements.");
        if (observedState.Any(view => view.Links.Any(link => link.IsHiddenInView == true || link.IsLoaded == false)))
            warnings.Add("At least one link is hidden in view or unloaded.");
        return warnings;
    }

    private static string? TryReadScopeBoxName(Document document, View view) => TryRead(() => {
        var parameter = view.get_Parameter(BuiltInParameter.VIEWER_VOLUME_OF_INTEREST_CROP);
        var id = parameter?.AsElementId();
        return id != null && id != ElementId.InvalidElementId ? document.GetElement(id)?.Name : null;
    });

    private static string? TryReadViewParameterElementName(Document document, View view, BuiltInParameter builtInParameter) => TryRead(() => {
        var parameter = view.get_Parameter(builtInParameter);
        var id = parameter?.AsElementId();
        return id != null && id != ElementId.InvalidElementId ? document.GetElement(id)?.Name : null;
    });

    private static string? GetPlanViewRangeLevelName(Document document, PlanViewRange range, PlanViewPlane plane) {
        var id = TryRead(() => range.GetLevelId(plane));
        return id != null && id != ElementId.InvalidElementId ? document.GetElement(id)?.Name : null;
    }

    private static string? TryReadLinkedElementName(Document document, ElementId? id) =>
        id != null && id != ElementId.InvalidElementId ? TryRead(() => document.GetElement(id)?.Name) : null;

    private static void AddTruncationIssue(List<RevitDataIssue> issues, string code, int count, int max, string typeName) {
        if (count <= max)
            return;
        issues.Add(new RevitDataIssue(code, RevitDataIssueSeverity.Warning, $"Observed {count} entries; returned first {max}.", TypeName: typeName));
    }

    public static RevitAgentContextResolveData Resolve(
        Document document,
        View? activeView,
        IReadOnlyCollection<ElementId>? currentSelection,
        RevitAgentContextResolveRequest request
    ) {
        var issues = new List<RevitDataIssue>();
        var referenceText = request.ReferenceText?.Trim() ?? string.Empty;
        var tokens = Tokenize(referenceText);
        if (tokens.Count == 0) {
            issues.Add(new RevitDataIssue(
                "AgentContextReferenceRequired",
                RevitDataIssueSeverity.Warning,
                "Reference text is required.",
                TypeName: nameof(RevitAgentContextResolveRequest)
            ));
            return new RevitAgentContextResolveData(PeDocumentIdentity.KeyOf(document).Value, referenceText, 0, [], issues);
        }

        var totalStopwatch = Stopwatch.StartNew();
        var allowedKinds = (request.HandleKinds ?? [])
            .Distinct()
            .ToHashSet();
        var filterByKind = allowedKinds.Count != 0;
        var candidates = new List<RevitAgentContextCandidate>();
        if (activeView != null && (!filterByKind || allowedKinds.Contains(RevitAgentContextHandleKind.View) || allowedKinds.Contains(RevitAgentContextHandleKind.Sheet)))
            candidates.AddRange(TimePhase("active-view", () => CreateActiveViewCandidates(document, activeView, tokens).ToList()));
        else if (activeView != null)
            Log.Debug("RevitAgentContext resolve skipped active-view source because requested handle kinds excluded views and sheets");

        if (!request.RequirePrintedContext && (!filterByKind || allowedKinds.Contains(RevitAgentContextHandleKind.Element)))
            candidates.AddRange(TimePhase("elements", () => CreateElementCandidates(document, activeView, currentSelection, tokens, issues)));
        else
            Log.Debug("RevitAgentContext resolve skipped element sources because printed context or handle kind filters excluded elements");

        if (!filterByKind || allowedKinds.Overlaps([RevitAgentContextHandleKind.View, RevitAgentContextHandleKind.Sheet, RevitAgentContextHandleKind.Family]))
            candidates.AddRange(TimePhase("browser", () => CreateBrowserCandidates(document, tokens, allowedKinds, request.RequirePrintedContext).ToList()));
        else
            Log.Debug("RevitAgentContext resolve skipped browser source because requested handle kinds excluded browser-backed handles");

        var maxResults = Clamp(request.MaxResults, 1, 50);
        var maxPerHandleKind = request.MaxPerHandleKind is > 0 ? Clamp(request.MaxPerHandleKind.Value, 1, 50) : (int?)null;
        var filteredCandidates = candidates
            .Where(candidate => candidate.Score > 0)
            .Where(candidate => !filterByKind || allowedKinds.Contains(candidate.Handle.Kind))
            .Where(candidate => !request.RequirePrintedContext || IsPrintedContextCandidate(candidate));
        var dedupedCandidates = filteredCandidates
            .GroupBy(candidate => $"{candidate.Handle.Kind}:{candidate.Handle.DocumentKey}:{candidate.Handle.ElementId}:{candidate.Handle.UniqueId}")
            .Select(group => RankCandidates(group).First());
        if (maxPerHandleKind != null) {
            dedupedCandidates = dedupedCandidates
                .GroupBy(candidate => candidate.Handle.Kind)
                .SelectMany(group => RankCandidates(group).Take(maxPerHandleKind.Value));
        }

        var results = RankCandidates(dedupedCandidates)
            .Take(maxResults)
            .Select(candidate => request.Compact ? CompactCandidate(candidate) : candidate)
            .ToList();

        if (results.Count == 0) {
            issues.Add(new RevitDataIssue(
                "AgentContextNoCandidates",
                RevitDataIssueSeverity.Info,
                $"No Revit context candidates matched '{referenceText}'.",
                TypeName: nameof(RevitAgentContextCandidate)
            ));
        }

        Log.Debug("RevitAgentContext resolve completed in {ElapsedMilliseconds} ms with {CandidateCount} raw candidate(s) and {ResultCount} result(s)", totalStopwatch.ElapsedMilliseconds, candidates.Count, results.Count);
        return new RevitAgentContextResolveData(PeDocumentIdentity.KeyOf(document).Value, referenceText, results.Count, results, issues);
    }

    private static IOrderedEnumerable<RevitAgentContextCandidate> RankCandidates(IEnumerable<RevitAgentContextCandidate> candidates) =>
        candidates.OrderByDescending(candidate => candidate.Score)
            .ThenByDescending(candidate => candidate.Provenance.Any(item => item.Kind == RevitAgentContextProvenanceKind.CurrentSelection))
            .ThenBy(candidate => candidate.Label, IgnoreCase);

    // Shared with GlanceAttentionCollector (same assembly).
    internal static RevitAgentActiveViewContext CreateActiveViewContext(Document document, View view) =>
        CreateActiveViewContext(document, view, CreateSheetPlacementIndex(document));

    private static RevitAgentActiveViewContext CreateActiveViewContext(
        Document document,
        View view,
        SheetPlacementIndex placementIndex
    ) => new(
        CreateHandle(document, view, RevitAgentContextHandleKind.View, view.Title),
        view.ViewType.ToString(),
        view.Title,
        view.Scale,
        view.GenLevel?.Name,
        TryRead(() => view.Discipline.ToString()),
        TryReadPhaseName(document, view),
        TryReadViewTemplateName(document, view),
        view.IsTemplate,
        view.CanBePrinted,
        view is ViewSheet,
        view is ViewSchedule,
        FindSheetPlacements(document, view, placementIndex).Take(8).ToList(),
        [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.ActiveView, "Current active Revit view.")]
    );

    private static RevitAgentSelectionContext CreateSelectionContext(
        Document document,
        IReadOnlyCollection<ElementId>? currentSelection,
        int maxEntries
    ) {
        var selectionIds = currentSelection?.ToList() ?? [];
        var entries = selectionIds
            .Select(document.GetElement)
            .Where(element => element != null)
            .Take(maxEntries)
            .Select(element => CreateSelectionEntry(document, element!))
            .ToList();
        return new RevitAgentSelectionContext(selectionIds.Count, entries.Count, entries);
    }

    private static RevitAgentSelectionEntry CreateSelectionEntry(Document document, Element element) {
        var family = element as FamilyInstance;
        return new RevitAgentSelectionEntry(
            CreateHandle(document, element, RevitAgentContextHandleKind.Element, CreateElementLabel(element, family)),
            element.GetType().Name,
            family?.Symbol?.Family?.Name,
            family?.Symbol?.Name,
            ReadMark(element),
            GetLevelName(document, element),
            [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.CurrentSelection, "Element is in the current Revit selection.")]
        );
    }

    private static RevitAgentVisibleElementSample CreateVisibleElementSample(
        Document document,
        Element element,
        IReadOnlyCollection<VisibleContextView>? visibleViews = null
    ) {
        var family = element as FamilyInstance;
        var viewHandles = (visibleViews ?? [])
            .Select(visibleView => CreateHandle(document, visibleView.View, RevitAgentContextHandleKind.View, visibleView.View.Title))
            .GroupBy(handle => $"{handle.DocumentKey}:{handle.ElementId}:{handle.UniqueId}")
            .Select(group => group.First())
            .ToList();
        var provenance = (visibleViews ?? [])
            .Select(visibleView => new RevitAgentContextProvenance(
                visibleView.Provenance.Any(item => item.Kind == RevitAgentContextProvenanceKind.ActiveView)
                    ? RevitAgentContextProvenanceKind.VisibleInActiveView
                    : RevitAgentContextProvenanceKind.VisibleInReferencedView,
                $"Element is visible in view '{visibleView.View.Title}'."
            ))
            .ToList();

        return new RevitAgentVisibleElementSample(
            CreateHandle(document, element, RevitAgentContextHandleKind.Element, CreateElementLabel(element, family)),
            element.GetType().Name,
            family?.Symbol?.Family?.Name,
            family?.Symbol?.Name,
            GetLevelName(document, element),
            provenance,
            viewHandles
        );
    }


    private static RevitAgentVisibleElementHandle CreateVisibleElementHandle(
        Document document,
        Element element,
        IReadOnlyCollection<VisibleContextView>? visibleViews = null
    ) {
        var viewHandles = (visibleViews ?? [])
            .Select(visibleView => CreateHandle(document, visibleView.View, RevitAgentContextHandleKind.View, visibleView.View.Title))
            .GroupBy(handle => $"{handle.DocumentKey}:{handle.ElementId}:{handle.UniqueId}")
            .Select(group => group.First())
            .ToList();
        var provenance = (visibleViews ?? [])
            .Select(visibleView => new RevitAgentContextProvenance(
                visibleView.Provenance.Any(item => item.Kind == RevitAgentContextProvenanceKind.ActiveView)
                    ? RevitAgentContextProvenanceKind.VisibleInActiveView
                    : RevitAgentContextProvenanceKind.VisibleInReferencedView,
                $"Element is visible in view '{visibleView.View.Title}'."
            ))
            .ToList();

        return new RevitAgentVisibleElementHandle(
            CreateHandle(document, element, RevitAgentContextHandleKind.Element, $"{element.Category?.Name ?? element.GetType().Name} {element.Id.Value()}"),
            provenance,
            viewHandles
        );
    }

    // Shared with ProjectIndexCollector and GlanceModelCollector: the one source of
    // unfiltered, non-template project totals ("true totals" in the read-envelope ADR).
    internal static RevitAgentBrowserSummary CreateBrowserSummary(Document document) => new(
        new FilteredElementCollector(document).OfClass(typeof(View)).Cast<View>().Count(view => !view.IsTemplate),
        new FilteredElementCollector(document).OfClass(typeof(ViewSheet)).Cast<ViewSheet>().Count(sheet => !sheet.IsTemplate),
        document.UserSchedules().Count(schedule => !schedule.IsTemplate),
        new FilteredElementCollector(document).OfClass(typeof(Family)).Count()
    );

    private static List<RevitAgentVisibleCategorySummary> CollectVisibleCategories(
        Document document,
        View activeView,
        int maxCategories,
        List<RevitDataIssue> issues,
        IReadOnlyCollection<string> requestedCategoryNames,
        int maxSampleElementsPerCategory
    ) {
        var visibleViews = new List<VisibleContextView> {
            new(
                activeView,
                [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.ActiveView, "Current active Revit view.")]
            )
        };
        var categoryFilter = CreateVisibleCategoryCollectorFilter(document, requestedCategoryNames);
        var visibleEntries = CollectVisibleEntries(document, visibleViews, categoryFilter, issues);
        return CreateVisibleCategories(
            document,
            visibleEntries,
            visibleViews,
            maxCategories,
            issues,
            requestedCategoryNames,
            maxSampleElementsPerCategory,
            false
        );
    }

    private static List<VisibleContextView> ResolveVisibleContextViews(
        Document document,
        View? activeView,
        RevitAgentVisibleContextRequest request,
        int maxViews,
        List<RevitDataIssue> issues
    ) {
        if (request.Scope == RevitAgentVisibleContextScope.ActiveViewVisible) {
            if (activeView != null) {
                return [new VisibleContextView(
                    activeView,
                    [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.ActiveView, "Current active Revit view.")]
                )];
            }

            issues.Add(new RevitDataIssue(
                "AgentContextNoActiveView",
                RevitDataIssueSeverity.Warning,
                "No active view is available.",
                TypeName: nameof(View)
            ));
            return [];
        }

        var visibleViews = new List<VisibleContextView>();
        var seenViewIds = new HashSet<long>();
        var viewIds = (request.ViewIds ?? [])
            .Distinct()
            .ToList();
        var viewUniqueIds = (request.ViewUniqueIds ?? [])
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();

        foreach (var viewId in viewIds)
            AddResolvedVisibleView(document, document.GetElement(viewId.ToElementId()), $"view id {viewId}", visibleViews, seenViewIds, issues);

        foreach (var uniqueId in viewUniqueIds)
            AddResolvedVisibleView(document, document.GetElement(uniqueId), $"view unique id '{uniqueId}'", visibleViews, seenViewIds, issues);

        if (visibleViews.Count == 0) {
            issues.Add(new RevitDataIssue(
                "AgentContextViewReferencesRequired",
                RevitDataIssueSeverity.Warning,
                "ViewReferences scope requires at least one resolvable view id or unique id.",
                TypeName: nameof(RevitAgentVisibleContextRequest)
            ));
            return [];
        }

        if (visibleViews.Count > maxViews) {
            issues.Add(new RevitDataIssue(
                "AgentContextVisibleViewsTruncated",
                RevitDataIssueSeverity.Warning,
                $"Visible context matched {visibleViews.Count} views; returning the first {maxViews}.",
                TypeName: nameof(View)
            ));
        }

        return visibleViews.Take(maxViews).ToList();
    }

    private static void AddResolvedVisibleView(
        Document document,
        Element? element,
        string referenceLabel,
        List<VisibleContextView> visibleViews,
        HashSet<long> seenViewIds,
        List<RevitDataIssue> issues
    ) {
        if (element is ViewSheet sheet) {
            foreach (var placedView in sheet.GetAllPlacedViews()
                         .Select(document.GetElement)
                         .OfType<View>()
                         .Where(view => !view.IsTemplate)) {
                if (seenViewIds.Add(placedView.Id.Value())) {
                    visibleViews.Add(new VisibleContextView(
                        placedView,
                        [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.SheetPlacement, $"View is placed on sheet '{sheet.SheetNumber} - {sheet.Name}' from {referenceLabel}.")]
                    ));
                }
            }
            return;
        }

        if (element is not View view) {
            issues.Add(new RevitDataIssue(
                "AgentContextVisibleViewReferenceNotFound",
                RevitDataIssueSeverity.Warning,
                $"Could not resolve {referenceLabel} to a Revit view.",
                TypeName: nameof(View)
            ));
            return;
        }

        if (view.IsTemplate) {
            issues.Add(new RevitDataIssue(
                "AgentContextVisibleViewReferenceTemplate",
                RevitDataIssueSeverity.Warning,
                $"Resolved {referenceLabel} to template view '{view.Title}', which cannot be used for visible element collection.",
                TypeName: nameof(View)
            ));
            return;
        }

        if (seenViewIds.Add(view.Id.Value())) {
            visibleViews.Add(new VisibleContextView(
                view,
                [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.ExplicitReference, $"View came from explicit reference {referenceLabel}.")]
            ));
        }
    }

    private static List<VisibleElementEntry> CollectVisibleEntries(
        Document document,
        IReadOnlyList<VisibleContextView> visibleViews,
        VisibleCategoryCollectorFilter categoryFilter,
        List<RevitDataIssue> issues
    ) {
        LogVisibleCategoryCollectorFilter(categoryFilter, visibleViews.Count);
        if (categoryFilter.RequestedNames.Count != 0 && categoryFilter.CategoryIds.Count == 0)
            return [];

        var entries = new List<VisibleElementEntry>();
        foreach (var visibleView in visibleViews) {
            try {
                var collector = new FilteredElementCollector(document, visibleView.View.Id)
                    .WhereElementIsNotElementType();
                if (categoryFilter.CategoryIds.Count != 0)
                    collector = collector.WherePasses(new ElementMulticategoryFilter(categoryFilter.CategoryIds));

                entries.AddRange(collector
                    .Where(element => element.Category != null)
                    .Select(element => new VisibleElementEntry(element, visibleView)));
            } catch (Exception ex) {
                issues.Add(new RevitDataIssue(
                    "AgentContextVisibleCollectFailed",
                    RevitDataIssueSeverity.Warning,
                    $"Failed to collect visible elements from view '{visibleView.View.Title}': {ex.Message}",
                    TypeName: visibleView.View.GetType().Name
                ));
            }
        }

        return entries;
    }

    private static VisibleCategoryCollectorFilter CreateVisibleCategoryCollectorFilter(
        Document document,
        IReadOnlyCollection<string> requestedCategoryNames
    ) {
        var requestedNames = requestedCategoryNames
            .Select(name => name.Trim())
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .ToHashSet(IgnoreCase);
        var documentCategories = document.Settings.Categories
            .Cast<Category>()
            .Where(category => category.Id != ElementId.InvalidElementId)
            .ToList();
        var categoryIds = requestedNames.Count == 0
            ? []
            : documentCategories
                .Where(category => requestedNames.Contains(category.Name))
                .Select(category => category.Id)
                .GroupBy(id => id.Value())
                .Select(group => group.First())
                .ToList();

        return new VisibleCategoryCollectorFilter(requestedNames, categoryIds, documentCategories.Count);
    }

    private static void LogVisibleCategoryCollectorFilter(
        VisibleCategoryCollectorFilter categoryFilter,
        int viewCollectorCount
    ) {
        if (categoryFilter.RequestedNames.Count == 0)
            return;

        var excludedDocumentCategoryCount = Math.Max(0, categoryFilter.DocumentCategoryCount - categoryFilter.CategoryIds.Count);
        Log.Information(
            "VisibleSummary category prefilter applied: RequestedCategories={RequestedCategories}, ResolvedCategories={ResolvedCategories}, UnresolvedCategories={UnresolvedCategories}, DocumentCategories={DocumentCategories}, ExcludedDocumentCategories={ExcludedDocumentCategories}, FilteredViewCollectors={FilteredViewCollectors}, AvoidedUnfilteredViewCollectors={AvoidedUnfilteredViewCollectors}",
            categoryFilter.RequestedNames.Count,
            categoryFilter.CategoryIds.Count,
            Math.Max(0, categoryFilter.RequestedNames.Count - categoryFilter.CategoryIds.Count),
            categoryFilter.DocumentCategoryCount,
            excludedDocumentCategoryCount,
            viewCollectorCount,
            categoryFilter.CategoryIds.Count == 0 ? 0 : viewCollectorCount
        );
    }

    private static List<RevitAgentVisibleCategorySummary> CreateVisibleCategories(
        Document document,
        IReadOnlyList<VisibleElementEntry> visibleEntries,
        IReadOnlyList<VisibleContextView> visibleViews,
        int maxCategories,
        List<RevitDataIssue> issues,
        IReadOnlyCollection<string> requestedCategoryNames,
        int maxReturnedElementsPerCategory,
        bool returnElementHandlesOnly
    ) {
        var requestedCategories = requestedCategoryNames
            .Select(name => name.Trim())
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .ToHashSet(IgnoreCase);
        var groupedElements = visibleEntries
            .Where(entry => entry.Element.Category != null)
            .GroupBy(entry => entry.Element.Category!.Name, IgnoreCase)
            .Where(group => requestedCategories.Count == 0 || requestedCategories.Contains(group.Key))
            .ToList();

        foreach (var missingCategory in requestedCategories.Except(groupedElements.Select(group => group.Key), IgnoreCase)) {
            issues.Add(new RevitDataIssue(
                "AgentContextVisibleCategoryNotFound",
                RevitDataIssueSeverity.Warning,
                $"No visible elements in requested view scope matched category '{missingCategory}'.",
                TypeName: nameof(Category),
                ParameterName: missingCategory
            ));
        }

        var provenanceKind = visibleViews.Any(view => view.Provenance.Any(item => item.Kind == RevitAgentContextProvenanceKind.ActiveView))
            ? RevitAgentContextProvenanceKind.VisibleInActiveView
            : RevitAgentContextProvenanceKind.VisibleInReferencedView;
        var provenanceDescription = visibleViews.Count == 1
            ? $"Category has visible elements in view '{visibleViews[0].View.Title}'."
            : $"Category has visible elements across {visibleViews.Count} referenced views.";

        return groupedElements
            .Select(group => {
                var elementGroups = group
                    .GroupBy(entry => entry.Element.Id.Value())
                    .Select(elementGroup => elementGroup.ToList())
                    .OrderBy(elementGroup => returnElementHandlesOnly
                        ? elementGroup[0].Element.Id.Value().ToString()
                        : CreateElementLabel(elementGroup[0].Element, elementGroup[0].Element as FamilyInstance), IgnoreCase)
                    .ToList();
                var returnedElementGroups = elementGroups
                    .Take(maxReturnedElementsPerCategory)
                    .ToList();
                var returnedElements = returnElementHandlesOnly
                    ? new List<RevitAgentVisibleElementSample>()
                    : returnedElementGroups
                        .Select(elementGroup => CreateVisibleElementSample(
                            document,
                            elementGroup[0].Element,
                            elementGroup.Select(entry => entry.VisibleView).ToList()
                        ))
                        .ToList();
                var returnedHandles = returnElementHandlesOnly
                    ? returnedElementGroups
                        .Select(elementGroup => CreateVisibleElementHandle(
                            document,
                            elementGroup[0].Element,
                            elementGroup.Select(entry => entry.VisibleView).ToList()
                        ))
                        .ToList()
                    : null;

                return new RevitAgentVisibleCategorySummary(
                    new RevitAgentContextHandle(
                        RevitAgentContextHandleKind.Category,
                        PeDocumentIdentity.KeyOf(document).Value,
                        null,
                        null,
                        group.Key,
                        group.Key
                    ),
                    elementGroups.Count,
                    returnedElements,
                    [new RevitAgentContextProvenance(provenanceKind, provenanceDescription)],
                    returnElementHandlesOnly ? returnedHandles?.Count ?? 0 : returnedElements.Count,
                    (returnElementHandlesOnly ? returnedHandles?.Count ?? 0 : returnedElements.Count) == elementGroups.Count,
                    returnedHandles
                );
            })
            .OrderByDescending(category => category.ElementCount)
            .ThenBy(category => category.Handle.Label, IgnoreCase)
            .Take(maxCategories)
            .ToList();
    }

    private static List<RevitAgentVisibleViewSummary> CreateVisibleViewSummaries(
        Document document,
        IReadOnlyList<VisibleContextView> visibleViews,
        IReadOnlyList<VisibleElementEntry> visibleEntries
    ) => visibleViews
        .Select(visibleView => new RevitAgentVisibleViewSummary(
            CreateHandle(document, visibleView.View, RevitAgentContextHandleKind.View, visibleView.View.Title),
            visibleView.View.ViewType.ToString(),
            visibleView.View.Title,
            visibleEntries
                .Where(entry => entry.VisibleView.View.Id.Value() == visibleView.View.Id.Value())
                .Select(entry => entry.Element.Id.Value())
                .Distinct()
                .Count(),
            visibleView.Provenance
        ))
        .OrderBy(summary => summary.Title, IgnoreCase)
        .ToList();

    private static IEnumerable<RevitAgentContextCandidate> CreateActiveViewCandidates(
        Document document,
        View activeView,
        IReadOnlyList<string> tokens
    ) {
        var viewContext = CreateActiveViewContext(document, activeView, CreateSheetPlacementIndex(document));
        var activeScore = tokens.Any(token => token is "this" or "active" or "current") ? 3 : 0;
        var viewScore = tokens.Any(token => token is "view" or "plan" or "sheet" or "schedule") ? 3 : 0;
        var labelScore = ScoreText(viewContext.Title, tokens);
        var score = activeScore + viewScore + labelScore;
        if (score > 0) {
            yield return new RevitAgentContextCandidate(
                viewContext.Handle,
                viewContext.Title,
                score,
                viewContext.Provenance,
                viewContext.SheetPlacements.Select(placement => placement.Sheet).ToList()
            );
        }

        foreach (var placement in viewContext.SheetPlacements) {
            var sheetScore = ScoreText($"{placement.SheetNumber} {placement.SheetName} {viewContext.Title}", tokens);
            if (sheetScore <= 0)
                continue;

            yield return new RevitAgentContextCandidate(
                placement.Sheet,
                $"{placement.SheetNumber} - {placement.SheetName}",
                sheetScore + 2,
                [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.SheetPlacement, $"Active view is placed on sheet {placement.SheetNumber}.")],
                [viewContext.Handle]
            );
        }
    }

    private static List<RevitAgentContextCandidate> CreateElementCandidates(
        Document document,
        View? activeView,
        IReadOnlyCollection<ElementId>? currentSelection,
        IReadOnlyList<string> tokens,
        List<RevitDataIssue> issues
    ) {
        var search = new ElementReferenceSearch(tokens);
        var exact = search.ExactIds
            .Distinct()
            .Select(id => document.GetElement(id.ToElementId()))
            .OfType<Element>()
            .Where(element => element is not (ElementType or View))
            .Select(element => {
                var selected = currentSelection?.Contains(element.Id) == true;
                var label = CreateElementLabel(element, element as FamilyInstance);
                return new RevitAgentContextCandidate(
                    CreateHandle(document, element, RevitAgentContextHandleKind.Element, label),
                    label,
                    search.ExactScore,
                    selected
                        ? [new(RevitAgentContextProvenanceKind.ExplicitReference, "Exact element ID."),
                            new(RevitAgentContextProvenanceKind.CurrentSelection, "Element is in the current Revit selection.")]
                        : [new(RevitAgentContextProvenanceKind.ExplicitReference, "Exact element ID.")],
                    []
                );
            })
            .ToList();
        if (search.ExactIds.Count == tokens.Count && exact.Count == search.ExactIds.Distinct().Count())
            return exact;

        var matches = CreateSelectionCandidates(document, currentSelection, tokens).Concat(exact).ToList();
        if (activeView != null && FilteredElementCollector.IsViewValidForElementIteration(document, activeView.Id)) {
            using var inView = new FilteredElementCollector(document, activeView.Id);
            ScanElementReferences(document, inView, ActiveViewReferenceScanLimit, search, matches, issues,
                new(RevitAgentContextProvenanceKind.VisibleInActiveView, $"Element matched in the active view '{activeView.Title}'."));
        }
        if (matches.Count == 0) {
            using var instances = new FilteredElementCollector(document).OfClass(typeof(FamilyInstance));
            ScanElementReferences(document, instances, DocumentFamilyReferenceScanLimit, search, matches, issues,
                new(RevitAgentContextProvenanceKind.SearchMatch, "Family instance matched in the document."));
        }
        return matches;
    }

    private static void ScanElementReferences(
        Document document,
        FilteredElementCollector collector,
        int limit,
        ElementReferenceSearch search,
        List<RevitAgentContextCandidate> matches,
        List<RevitDataIssue> issues,
        RevitAgentContextProvenance provenance
    ) {
        var count = 0;
        foreach (var element in collector.WhereElementIsNotElementType()) {
            if (++count > limit) {
                issues.Add(new RevitDataIssue(
                    "AgentContextElementSearchTruncated",
                    RevitDataIssueSeverity.Info,
                    $"Element search scanned the first {limit} candidates from {provenance.Kind}.",
                    TypeName: nameof(RevitAgentContextCandidate)
                ));
                break;
            }

            if (element is View || element.Category is not { } category)
                continue;

            var type = document.GetElement(element.GetTypeId());
            var name = TryRead(() => element.Name);
            var mark = ReadMark(element);
            var text = $"{category.Name} {(type as ElementType)?.FamilyName} {type?.Name} {name} {mark} {element.Id.Value()}";
            var score = search.TextScore(text);
            if (score == 0)
                continue;

            var label = CreateElementLabel(element, type as ElementType, mark, name);
            matches.Add(new RevitAgentContextCandidate(
                CreateHandle(document, element, RevitAgentContextHandleKind.Element, label),
                label,
                score,
                [provenance],
                []
            ));
        }
    }

    private static IEnumerable<RevitAgentContextCandidate> CreateSelectionCandidates(
        Document document,
        IReadOnlyCollection<ElementId>? currentSelection,
        IReadOnlyList<string> tokens
    ) {
        var entries = (currentSelection ?? [])
            .Select(document.GetElement)
            .OfType<Element>()
            .Where(element => element is not (ElementType or View))
            .Take(50)
            .Select(element => CreateSelectionEntry(document, element));
        var selectionIntent = tokens.Any(token => token is "selected" or "selection" or "equipment") ? 4 : 0;
        foreach (var entry in entries) {
            var score = selectionIntent + ScoreText($"{entry.Handle.Label} {entry.Handle.CategoryName} {entry.FamilyName} {entry.TypeName} {entry.Mark} {entry.LevelName} {entry.Handle.ElementId}", tokens);
            if (score <= 0)
                continue;

            yield return new RevitAgentContextCandidate(
                entry.Handle,
                entry.Handle.Label,
                score,
                entry.Provenance,
                []
            );
        }
    }

    private static IEnumerable<RevitAgentContextCandidate> CreateBrowserCandidates(
        Document document,
        IReadOnlyList<string> tokens,
        IReadOnlyCollection<RevitAgentContextHandleKind> allowedKinds,
        bool requirePrintedContext
    ) {
        var placementIndex = TimePhase("browser-placement-index", () => CreateSheetPlacementIndex(document));
        var filterByKind = allowedKinds.Count != 0;
        if (!filterByKind || allowedKinds.Contains(RevitAgentContextHandleKind.View)) foreach (var view in new FilteredElementCollector(document).OfClass(typeof(View)).Cast<View>().Where(view => !view.IsTemplate)) {
            var placements = FindSheetPlacements(document, view, placementIndex);
            if (requirePrintedContext && placements.Count == 0)
                continue;
            var text = $"{view.Title} {view.ViewType} {view.GenLevel?.Name} {TryRead(() => view.Discipline.ToString())} {string.Join(" ", placements.Select(placement => $"{placement.SheetNumber} {placement.SheetName}"))}";
            var score = ScoreText(text, tokens) + (placements.Count > 0 && tokens.Any(token => token is "printed" or "print" or "sheet") ? 2 : 0);
            if (score > 0) {
                yield return new RevitAgentContextCandidate(
                    CreateHandle(document, view, RevitAgentContextHandleKind.View, view.Title),
                    view.Title,
                    score,
                    [new RevitAgentContextProvenance(placements.Count > 0 ? RevitAgentContextProvenanceKind.PrintedContext : RevitAgentContextProvenanceKind.BrowserIndex, placements.Count > 0 ? "View is placed on a sheet and can participate in printed context." : "View matched the project browser view index.")],
                    placements.Select(placement => placement.Sheet).ToList()
                );
            }
        }

        foreach (var sheet in new FilteredElementCollector(document).OfClass(typeof(ViewSheet)).Cast<ViewSheet>().Where(sheet => !sheet.IsTemplate)) {
            var score = ScoreText($"{sheet.SheetNumber} {sheet.Name}", tokens) + (tokens.Any(token => token is "sheet" or "printed" or "print") ? 1 : 0);
            if (score > 0) {
                yield return new RevitAgentContextCandidate(
                    CreateHandle(document, sheet, RevitAgentContextHandleKind.Sheet, $"{sheet.SheetNumber} - {sheet.Name}"),
                    $"{sheet.SheetNumber} - {sheet.Name}",
                    score,
                    [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.PrintedContext, "Sheet matched printed/browser context.")],
                    GetPlacedViewHandles(document, sheet, placementIndex)
                );
            }
        }

        if (!requirePrintedContext && (!filterByKind || allowedKinds.Contains(RevitAgentContextHandleKind.Family))) foreach (var family in new FilteredElementCollector(document).OfClass(typeof(Family)).Cast<Family>()) {
            var score = ScoreText(family.Name, tokens) + (tokens.Contains("family") ? 1 : 0);
            if (score > 0) {
                yield return new RevitAgentContextCandidate(
                    CreateHandle(document, family, RevitAgentContextHandleKind.Family, family.Name),
                    family.Name,
                    score,
                    [new RevitAgentContextProvenance(RevitAgentContextProvenanceKind.BrowserIndex, "Family matched the project browser family index.")],
                    []
                );
            }
        }
    }


    private static bool IsPrintedContextCandidate(RevitAgentContextCandidate candidate) =>
        candidate.Provenance.Any(provenance => provenance.Kind is RevitAgentContextProvenanceKind.PrintedContext or RevitAgentContextProvenanceKind.SheetPlacement)
        || candidate.RelatedHandles.Any(handle => handle.Kind == RevitAgentContextHandleKind.Sheet);

    private static RevitAgentContextCandidate CompactCandidate(RevitAgentContextCandidate candidate) => new(
        candidate.Handle,
        candidate.Label,
        candidate.Score,
        candidate.Provenance.Take(1).ToList(),
        candidate.RelatedHandles
            .Where(handle => handle.Kind is RevitAgentContextHandleKind.View or RevitAgentContextHandleKind.Sheet)
            .Take(4)
            .ToList()
    );

    private static List<RevitAgentViewSheetPlacement> FindSheetPlacements(Document document, View view, SheetPlacementIndex placementIndex) {
        if (view is ViewSheet activeSheet)
            return [CreateSheetPlacement(document, activeSheet, true)];

        var placements = placementIndex.SheetPlacementsByViewId.TryGetValue(view.Id.Value(), out var sheetPlacements)
            ? sheetPlacements
            : [];

        return placements
            .GroupBy(placement => placement.Sheet.ElementId)
            .Select(group => group.First())
            .OrderBy(placement => placement.SheetNumber, IgnoreCase)
            .ThenBy(placement => placement.SheetName, IgnoreCase)
            .ToList();
    }

    private static RevitAgentViewSheetPlacement CreateSheetPlacement(Document document, ViewSheet sheet, bool isActiveSheet) => new(
        CreateHandle(document, sheet, RevitAgentContextHandleKind.Sheet, $"{sheet.SheetNumber} - {sheet.Name}"),
        sheet.SheetNumber,
        sheet.Name,
        isActiveSheet
    );

    private static List<RevitAgentContextHandle> GetPlacedViewHandles(Document document, ViewSheet sheet, SheetPlacementIndex placementIndex) =>
        placementIndex.PlacedViewHandlesBySheetId.TryGetValue(sheet.Id.Value(), out var handles) ? handles : [];

    private static SheetPlacementIndex CreateSheetPlacementIndex(Document document) {
        var sheetPlacementsByViewId = new Dictionary<long, List<RevitAgentViewSheetPlacement>>();
        var placedViewHandlesBySheetId = new Dictionary<long, List<RevitAgentContextHandle>>();

        foreach (var sheet in new FilteredElementCollector(document).OfClass(typeof(ViewSheet)).Cast<ViewSheet>().Where(sheet => !sheet.IsTemplate)) {
            foreach (var viewport in sheet.GetAllViewports().Select(document.GetElement).OfType<Viewport>()) {
                if (document.GetElement(viewport.ViewId) is not View placedView)
                    continue;
                Add(sheetPlacementsByViewId, placedView.Id.Value(), CreateSheetPlacement(document, sheet, false));
                Add(placedViewHandlesBySheetId, sheet.Id.Value(), CreateHandle(document, placedView, RevitAgentContextHandleKind.View, placedView.Title));
            }
        }

        foreach (var instance in new FilteredElementCollector(document).OfClass(typeof(ScheduleSheetInstance)).Cast<ScheduleSheetInstance>()) {
            if (document.GetElement(instance.OwnerViewId) is not ViewSheet sheet || document.GetElement(instance.ScheduleId) is not ViewSchedule schedule)
                continue;
            Add(sheetPlacementsByViewId, schedule.Id.Value(), CreateSheetPlacement(document, sheet, false));
        }

        return new SheetPlacementIndex(sheetPlacementsByViewId, placedViewHandlesBySheetId);
    }

    private static void Add<T>(Dictionary<long, List<T>> dictionary, long key, T value) {
        if (!dictionary.TryGetValue(key, out var values)) {
            values = [];
            dictionary[key] = values;
        }

        values.Add(value);
    }

    private sealed record SheetPlacementIndex(
        IReadOnlyDictionary<long, List<RevitAgentViewSheetPlacement>> SheetPlacementsByViewId,
        IReadOnlyDictionary<long, List<RevitAgentContextHandle>> PlacedViewHandlesBySheetId
    );

    private static RevitAgentContextHandle CreateHandle(
        Document document,
        Element element,
        RevitAgentContextHandleKind kind,
        string label
    ) => new(
        kind,
        PeDocumentIdentity.KeyOf(document).Value,
        element.Id.Value(),
        element.UniqueId,
        label,
        element.Category?.Name
    );

    private static string CreateElementLabel(Element element, FamilyInstance? family) =>
        CreateElementLabel(element, family?.Symbol, ReadMark(element), TryRead(() => element.Name));

    private static string CreateElementLabel(Element element, ElementType? type, string? mark, string? name) {
        var parts = new[] {
                type?.FamilyName,
                ((Element?)type)?.Name,
                mark,
                name
            }
            .Where(part => !string.IsNullOrWhiteSpace(part))
            .Distinct(IgnoreCase)
            .ToList();
        return parts.Count == 0 ? $"{element.GetType().Name} {element.Id.Value()}" : string.Join(" / ", parts);
    }

    private static string? GetLevelName(Document document, Element element) {
        if (element.LevelId != ElementId.InvalidElementId && document.GetElement(element.LevelId) is Level level)
            return level.Name;
        return null;
    }

    private static string? ReadMark(Element element) => TryRead(() =>
        (element.get_Parameter(BuiltInParameter.ALL_MODEL_MARK) ?? element.LookupParameter("Mark"))?.AsString());

    private static string? TryReadViewTemplateName(Document document, View view) => TryRead(() =>
        view.ViewTemplateId != ElementId.InvalidElementId && document.GetElement(view.ViewTemplateId) is View template
            ? template.Name
            : null
    );

    private static string? TryReadPhaseName(Document document, View view) => TryRead(() => {
        var parameter = view.get_Parameter(BuiltInParameter.VIEW_PHASE);
        if (parameter == null || parameter.AsElementId() == ElementId.InvalidElementId)
            return null;
        return document.GetElement(parameter.AsElementId())?.Name;
    });

    private static T? TryRead<T>(Func<T?> read) {
        try {
            return read();
        } catch {
            return default;
        }
    }

    private static T TimePhase<T>(string phase, Func<T> action) {
        var stopwatch = Stopwatch.StartNew();
        var result = action();
        Log.Debug("RevitAgentContext {Phase} collected in {ElapsedMilliseconds} ms", phase, stopwatch.ElapsedMilliseconds);
        return result;
    }

    private static int ScoreText(string? text, IReadOnlyList<string> tokens) {
        if (string.IsNullOrWhiteSpace(text))
            return 0;

        var normalized = text.ToLowerInvariant();
        return tokens.Count(token => normalized.Contains(token, StringComparison.OrdinalIgnoreCase));
    }

    private static int Clamp(int value, int min, int max) => Math.Min(Math.Max(value, min), max);

    // Omitted (null) limits take the generous default silently; only a caller-supplied
    // out-of-range value earns an AgentContextRequestLimitAdjusted warning.
    private static int BoundRequestedCount(
        int? requested,
        int fallback,
        int min,
        int max,
        string typeName,
        string propertyName,
        List<RevitDataIssue> issues
    ) {
        if (requested is not { } value)
            return Clamp(fallback, min, max);

        var bounded = Clamp(value, min, max);
        if (bounded != value) {
            issues.Add(new RevitDataIssue(
                "AgentContextRequestLimitAdjusted",
                RevitDataIssueSeverity.Warning,
                $"{propertyName} must be between {min} and {max}; using {bounded}.",
                TypeName: typeName,
                ParameterName: propertyName
            ));
        }

        return bounded;
    }

    private static IReadOnlyList<string> Tokenize(string value) => value
        .ToLowerInvariant()
        .Split(value.Select(character => char.IsLetterOrDigit(character) ? ' ' : character).Distinct().Where(character => !char.IsLetterOrDigit(character)).ToArray(), StringSplitOptions.RemoveEmptyEntries)
        .Select(token => token.Trim())
        .Where(token => token.Length > 1 || char.IsDigit(token[0]))
        .Where(token => token is not "the" and not "this" and not "that" and not "with" and not "from")
        .ToList();
}
