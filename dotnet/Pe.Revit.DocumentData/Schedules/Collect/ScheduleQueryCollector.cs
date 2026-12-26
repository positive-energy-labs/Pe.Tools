using Pe.Revit.Tasks;
using Pe.Revit.Parameters;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Schedules;
using Serilog;
using System.Globalization;

namespace Pe.Revit.DocumentData.Schedules.Collect;

public static class ScheduleQueryCollector {
    private const long SlowScheduleProjectionThresholdMs = 250;

    public static ScheduleQueryData Collect(
        Document doc,
        ScheduleQuery? query = null,
        View? activeView = null
    ) {
        var issues = new List<RevitDataIssue>();
        var effectiveQuery = query ?? new ScheduleQuery();
        var budget = RevitDataOutputBudgets.WithDefaults(effectiveQuery.Budget, maxEntries: 5, maxRowsPerEntry: 25);
        effectiveQuery = effectiveQuery with { Budget = budget };
        var resolution = ResolveQuery(doc, effectiveQuery, activeView, issues);
        AddResolutionDiagnostics(resolution, issues);
        var allEntries = resolution.Schedules
            .Select(schedule => TryCollectProjection(doc, schedule, effectiveQuery, issues))
            .Where(entry => entry != null)
            .Cast<ScheduleRenderedScheduleEntry>()
            .ToList();
        var maxEntries = effectiveQuery.Budget?.MaxEntries;
        var entries = maxEntries is > 0
            ? allEntries.Take(maxEntries.Value).ToList()
            : allEntries;
        var truncated = maxEntries is > 0 && allEntries.Count > entries.Count;
        if (truncated) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleQueryTruncated",
                $"Returned {entries.Count} of {allEntries.Count} matching schedule(s). Increase budget.maxEntries to expand."
            ));
        }

        return new ScheduleQueryData(
            doc.Title,
            resolution.QueryKind,
            resolution.RequestedScheduleCount,
            entries.Count,
            entries,
            RevitDataOutputBudgets.ProjectIssues(issues, budget),
            new RevitDataResultPage(allEntries.Count, entries.Count, truncated)
        );
    }

    internal static ScheduleRenderedScheduleEntry? CollectRequestedCells(
        Document doc,
        ViewSchedule schedule,
        IReadOnlyCollection<(int RowNumber, int ColumnNumber)> coordinates,
        List<RevitDataIssue> issues
    ) {
        var rows = coordinates.Select(item => item.RowNumber).ToHashSet();
        var columns = coordinates.Select(item => item.ColumnNumber).ToHashSet();
        return TryCollectProjection(doc, schedule, new ScheduleQuery {
            Projection = new ScheduleQueryProjection { View = RevitDataResultView.Full, IncludeBindings = true }
        }, issues, rows, columns);
    }

    private static QueryResolution ResolveQuery(
        Document doc,
        ScheduleQuery? query,
        View? activeView,
        List<RevitDataIssue> issues
    ) {
        var effectiveQuery = query ?? new ScheduleQuery();
        return effectiveQuery.Kind switch {
            ScheduleQueryKind.CurrentActiveView => ResolveCurrentActiveView(activeView, issues),
            ScheduleQueryKind.ScheduleNames => ResolveScheduleNames(doc, effectiveQuery, issues),
            _ => ResolveScheduleReferences(doc, effectiveQuery, issues)
        };
    }

    private static void AddResolutionDiagnostics(
        QueryResolution resolution,
        List<RevitDataIssue> issues
    ) {
        if (resolution.RequestedScheduleCount == 0) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleQueryNoScheduleReferencesSupplied",
                resolution.QueryKind switch {
                    ScheduleQueryKind.ScheduleNames => "Schedule query requested names but no non-blank scheduleNames were supplied.",
                    ScheduleQueryKind.ScheduleReferences => "Schedule query requested references but no scheduleIds or scheduleUniqueIds were supplied.",
                    _ => "Schedule query did not include a usable schedule reference."
                }
            ));
        }

        if (resolution.RequestedScheduleCount != 0 && resolution.Schedules.Count == 0) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleQueryResolvedZeroSchedules",
                $"Resolved zero schedule(s) from {resolution.RequestedScheduleCount} requested reference(s). Use revit.catalog.schedules to discover valid schedule handles."
            ));
        }
    }

    private static QueryResolution ResolveCurrentActiveView(
        View? activeView,
        List<RevitDataIssue> issues
    ) {
        if (activeView != null && activeView.Document.TryGetUserSchedule(activeView.Id, out var schedule) && !schedule.IsTemplate) {
            return new QueryResolution(
                ScheduleQueryKind.CurrentActiveView,
                1,
                [schedule]
            );
        }

        issues.Add(ScheduleCollectorSupport.Warning(
            "ScheduleCurrentActiveViewUnavailable",
            "Active view is not a supported non-template schedule view.",
            activeView?.GetType().Name
        ));
        return new QueryResolution(ScheduleQueryKind.CurrentActiveView, 1, []);
    }

    private static QueryResolution ResolveScheduleReferences(
        Document doc,
        ScheduleQuery query,
        List<RevitDataIssue> issues
    ) {
        var schedules = new List<ViewSchedule>();
        var seenIds = new HashSet<long>();
        var scheduleIds = (query.ScheduleIds ?? [])
            .Distinct()
            .ToList();
        var scheduleUniqueIds = (query.ScheduleUniqueIds ?? [])
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();

        foreach (var scheduleId in scheduleIds) {
            var schedule = doc.TryGetUserSchedule(scheduleId.ToElementId(), out var found) ? found : null;
            _ = TryAddResolvedSchedule(
                schedules,
                seenIds,
                schedule,
                issues,
                "ScheduleReferenceIdNotFound",
                $"Could not resolve schedule id {scheduleId}.",
                scheduleId.ToString()
            );
        }

        foreach (var scheduleUniqueId in scheduleUniqueIds) {
            var schedule = doc.GetElement(scheduleUniqueId) is { } element && doc.TryGetUserSchedule(element.Id, out var found) ? found : null;
            _ = TryAddResolvedSchedule(
                schedules,
                seenIds,
                schedule,
                issues,
                "ScheduleReferenceUniqueIdNotFound",
                $"Could not resolve schedule unique id '{scheduleUniqueId}'.",
                scheduleUniqueId
            );
        }

        return new QueryResolution(
            ScheduleQueryKind.ScheduleReferences,
            scheduleIds.Count + scheduleUniqueIds.Count,
            schedules
        );
    }

    private static QueryResolution ResolveScheduleNames(
        Document doc,
        ScheduleQuery query,
        List<RevitDataIssue> issues
    ) {
        var requestedNames = (query.ScheduleNames ?? [])
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var candidates = doc.UserSchedules().Where(schedule => !schedule.IsTemplate).ToList();
        var schedules = new List<ViewSchedule>();
        var seenIds = new HashSet<long>();

        foreach (var scheduleName in requestedNames) {
            var matches = candidates
                .Where(schedule => string.Equals(schedule.Name, scheduleName, StringComparison.OrdinalIgnoreCase))
                .OrderBy(schedule => schedule.Name, StringComparer.OrdinalIgnoreCase)
                .ToList();

            if (matches.Count == 0) {
                issues.Add(ScheduleCollectorSupport.Warning(
                    "ScheduleReferenceNameNotFound",
                    $"Could not resolve schedule name '{scheduleName}'.",
                    scheduleName
                ));
                continue;
            }

            foreach (var schedule in matches) {
                if (seenIds.Add(schedule.Id.Value()))
                    schedules.Add(schedule);
            }
        }

        return new QueryResolution(
            ScheduleQueryKind.ScheduleNames,
            requestedNames.Count,
            schedules
        );
    }

    private static ScheduleRenderedScheduleEntry? TryCollectProjection(
        Document doc,
        ViewSchedule schedule,
        ScheduleQuery query,
        List<RevitDataIssue> issues,
        IReadOnlyCollection<int>? requestedRows = null,
        IReadOnlyCollection<int>? requestedColumns = null
    ) {
        var totalStopwatch = Stopwatch.StartNew();
        long sheetPlacementsMs = 0;
        long visibleSubjectsMs = 0;
        long subjectsMs = 0;
        long bodySectionMs = 0;
        long columnContextsMs = 0;
        long subjectContextsMs = 0;
        long rowsMs = 0;
        long projectRowsMs = 0;
        long bindingsMs = 0;

        try {
            var sheetPlacements = Measure(
                () => ScheduleCollectorSupport.CollectSheetPlacements(doc, schedule),
                out sheetPlacementsMs
            );
            var subjectElements = Measure(
                () => ScheduleRenderedSubjectCollector.CollectVisibleSubjects(doc, schedule),
                out visibleSubjectsMs
            );
            var subjects = Measure(
                () => ScheduleRenderedSubjectCollector.CollectSubjects(subjectElements),
                out subjectsMs
            );
            var bodySection = Measure(
                () => ScheduleCollectorSupport.SafeGet(() => schedule.GetTableData().GetSectionData(SectionType.Body)),
                out bodySectionMs
            );
            var contexts = bodySection == null
                ? []
                : Measure(
                    () => CollectColumnContexts(doc, schedule, bodySection),
                    out columnContextsMs
                );
            var contextByColumnNumber = contexts.ToDictionary(context => context.Column.ColumnNumber);
            var comparableContexts = contexts
                .Where(context => context.IsComparable)
                .ToList();
            var resolutionCache = new ScheduleParameterResolutionCache(doc);
            var subjectContexts = bodySection == null
                ? []
                : Measure(
                    () => CollectSubjectContexts(doc, comparableContexts, subjectElements, subjects, resolutionCache),
                    out subjectContextsMs
                );
            var collectedRows = bodySection == null
                ? []
                : Measure(
                    () => CollectRows(schedule, bodySection, contexts, contextByColumnNumber, subjectContexts),
                    out rowsMs
                );
            if (VerifyMembership(schedule, collectedRows, subjectElements, issues)) {
                contexts = CollectColumnContexts(doc, schedule, schedule.GetTableData().GetSectionData(SectionType.Body));
                resolutionCache = new ScheduleParameterResolutionCache(doc);
            }
            var rows = collectedRows.Select(item => item.Row).ToList();
            var bindingSummary = SummarizeBinding(collectedRows);
            var projection = query.Projection ?? new ScheduleQueryProjection();
            var requestedRowNumbers = requestedRows?.ToHashSet();
            var requestedColumnNumbers = requestedColumns?.ToHashSet();
            var selectedRows = requestedRowNumbers == null ? rows : rows.Where(row => requestedRowNumbers.Contains(row.RowNumber)).ToList();
            var selectedContexts = requestedColumnNumbers == null ? contexts : contexts.Where(context => requestedColumnNumbers.Contains(context.Column.ColumnNumber)).ToList();
            var projectedRows = Measure(
                () => ProjectRows(schedule.Name, selectedRows, contexts, projection, requestedRows == null ? query.Budget : null, issues),
                out projectRowsMs
            );
            if (projection.IncludeBindings && contexts.Count != 0) {
                projectedRows = Measure(
                    () => ResolveRowBindings(doc, projectedRows, selectedContexts, subjectElements, resolutionCache, schedule.Definition.IsItemized),
                    out bindingsMs
                );
            }

            var rowIssues = projectedRows.SelectMany(row => row.Issues ?? []).ToList();
            var includeAll = projection.View == RevitDataResultView.Full;
            var includeRows = includeAll || projection.View == RevitDataResultView.Rows || projection.IncludeRows || projection.IncludeOnlyRowsWithIssues;
            var includeColumns = includeAll || projection.IncludeColumns || includeRows;
            var includeSubjects = includeAll || projection.View == RevitDataResultView.Handles || projection.IncludeSubjects;

            if (subjects.Count != 0) {
                if (bindingSummary.UnboundRowCount != 0) {
                    issues.Add(ScheduleCollectorSupport.Warning(
                        "ScheduleRowSubjectBindingIncomplete",
                        $"{bindingSummary.UnboundRowCount} bindable data row(s) could not be bound to visible schedule subjects.",
                        schedule.Name
                    ));
                }
            }

            LogSlowProjection(
                schedule,
                totalStopwatch.ElapsedMilliseconds,
                sheetPlacementsMs,
                visibleSubjectsMs,
                subjectsMs,
                bodySectionMs,
                columnContextsMs,
                subjectContextsMs,
                rowsMs,
                projectRowsMs,
                bindingsMs,
                subjectElements.Count,
                subjects.Count,
                contexts.Count,
                rows.Count,
                projectedRows.Count,
                bindingSummary
            );

            return new ScheduleRenderedScheduleEntry(
                schedule.Id.Value(),
                schedule.UniqueId,
                schedule.Name,
                ScheduleCollectorSupport.GetCategoryName(doc, schedule),
                schedule.IsTemplate,
                sheetPlacements.Count != 0,
                sheetPlacements,
                rows.Count == 0,
                bindingSummary.BindingStatus,
                bindingSummary.NotApplicableRowCount,
                bindingSummary.NonBindableRowCount,
                bindingSummary.BindableRowCount,
                bindingSummary.BoundRowCount,
                bindingSummary.UnboundRowCount,
                rows.Count,
                subjects.Count,
                includeSubjects ? subjects : [],
                includeColumns ? selectedContexts.Select(context => context.Column).ToList() : [],
                includeRows ? projectedRows : [],
                rowIssues
            );
        } catch (Exception ex) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleProjectionFailed",
                ex.Message,
                schedule.Name
            ));
            return null;
        }
    }

    private static void LogSlowProjection(
        ViewSchedule schedule,
        long totalMs,
        long sheetPlacementsMs,
        long visibleSubjectsMs,
        long subjectsMs,
        long bodySectionMs,
        long columnContextsMs,
        long subjectContextsMs,
        long rowsMs,
        long projectRowsMs,
        long bindingsMs,
        int visibleSubjectElementCount,
        int subjectCount,
        int columnCount,
        int rowCount,
        int projectedRowCount,
        BindingSummary bindingSummary
    ) {
        if (totalMs < SlowScheduleProjectionThresholdMs)
            return;

        Log.Information(
            "ScheduleQuery slow projection: Schedule={ScheduleName}, ScheduleId={ScheduleId}, TotalMs={TotalMs}, SheetPlacementsMs={SheetPlacementsMs}, VisibleSubjectsMs={VisibleSubjectsMs}, SubjectDtosMs={SubjectDtosMs}, BodySectionMs={BodySectionMs}, ColumnContextsMs={ColumnContextsMs}, SubjectContextsMs={SubjectContextsMs}, RowsMs={RowsMs}, ProjectRowsMs={ProjectRowsMs}, BindingsMs={BindingsMs}, VisibleSubjectElements={VisibleSubjectElements}, Subjects={Subjects}, Columns={Columns}, Rows={Rows}, ProjectedRows={ProjectedRows}, BoundRows={BoundRows}, UnboundRows={UnboundRows}",
            schedule.Name,
            schedule.Id.Value(),
            totalMs,
            sheetPlacementsMs,
            visibleSubjectsMs,
            subjectsMs,
            bodySectionMs,
            columnContextsMs,
            subjectContextsMs,
            rowsMs,
            projectRowsMs,
            bindingsMs,
            visibleSubjectElementCount,
            subjectCount,
            columnCount,
            rowCount,
            projectedRowCount,
            bindingSummary.BoundRowCount,
            bindingSummary.UnboundRowCount
        );
    }

    private static T Measure<T>(Func<T> action, out long elapsedMilliseconds) {
        var stopwatch = Stopwatch.StartNew();
        var result = action();
        elapsedMilliseconds = stopwatch.ElapsedMilliseconds;
        return result;
    }


    private static List<ScheduleRenderedRow> ProjectRows(
        string scheduleName,
        IReadOnlyList<ScheduleRenderedRow> rows,
        IReadOnlyList<ColumnContext> contexts,
        ScheduleQueryProjection projection,
        RevitDataOutputBudget? budget,
        List<RevitDataIssue> issues
    ) {
        var auditedRows = projection.RequiredFieldAudit == null
            ? rows
            : rows.Select(row => row with { Issues = CollectRequiredFieldIssues(row, contexts, projection.RequiredFieldAudit) }).ToList();
        if (projection.IncludeOnlyRowsWithIssues)
            auditedRows = auditedRows.Where(row => row.Issues?.Count > 0).ToList();

        if (projection.RequiredFieldAudit != null && auditedRows.Count == 0) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleRequiredFieldAuditNoRows",
                $"Required-field audit produced zero rows for schedule '{scheduleName}'. Check field names or remove includeOnlyRowsWithIssues.",
                scheduleName
            ));
        }

        var maxRows = budget?.MaxRowsPerEntry;
        var returnedRows = maxRows is > -1
            ? auditedRows.Take(maxRows.Value).ToList()
            : auditedRows.ToList();
        if (maxRows is > -1 && auditedRows.Count > returnedRows.Count) {
            issues.Add(ScheduleCollectorSupport.Warning(
                "ScheduleRowsTruncated",
                $"Returned {returnedRows.Count} of {auditedRows.Count} row(s) for schedule '{scheduleName}'. Increase budget.maxRowsPerEntry to expand.",
                scheduleName
            ));
        }

        if (projection.IncludeCellValues || projection.View == RevitDataResultView.Full)
            return returnedRows;

        return returnedRows.Select(row => row with { Values = [] }).ToList();
    }

    private static List<ScheduleRenderedCellIssue> CollectRequiredFieldIssues(
        ScheduleRenderedRow row,
        IReadOnlyList<ColumnContext> contexts,
        ScheduleRequiredFieldAudit audit
    ) {
        if (row.Kind != ScheduleRenderedRowKind.Data)
            return [];

        var fieldNames = ScheduleCollectorSupport.ToFilterSet(audit.FieldNames);
        var issues = new List<ScheduleRenderedCellIssue>();
        for (var i = 0; i < contexts.Count && i < row.Values.Count; i++) {
            var context = contexts[i];
            if (fieldNames.Count != 0
                && !fieldNames.Contains(context.Column.FieldName)
                && !fieldNames.Contains(context.Column.HeaderText))
                continue;

            var normalized = ScheduleCollectorSupport.NormalizeCellText(row.Values[i]);
            var isBlank = string.IsNullOrWhiteSpace(normalized)
                || (audit.TreatDashAsBlank && normalized is "-" or "--" or "—");
            var isDefault = audit.TreatZeroAsDefault && (normalized == "0" || normalized == "0.0" || normalized == "0.00");
            if (!isBlank && !isDefault)
                continue;

            var code = isBlank ? "RequiredScheduleFieldBlank" : "RequiredScheduleFieldDefault";
            issues.Add(new ScheduleRenderedCellIssue(
                row.RowNumber,
                context.Column.ColumnNumber,
                context.Column.FieldName,
                context.Column.HeaderText,
                code,
                $"{context.Column.HeaderText} is {(isBlank ? "blank" : "default/zero")}."
            ));
        }

        return issues;
    }

    private static List<ColumnContext> CollectColumnContexts(
        Document doc,
        ViewSchedule schedule,
        TableSectionData bodySection
    ) {
        var contexts = new List<ColumnContext>();
        var visibleColumnNumber = bodySection.FirstColumnNumber;

        for (var fieldIndex = 0;
             fieldIndex < schedule.Definition.GetFieldCount() && visibleColumnNumber <= bodySection.LastColumnNumber;
             fieldIndex++) {
            var field = schedule.Definition.GetField(fieldIndex);
            if (field.IsHidden)
                continue;

            var fieldName = field.GetName();
            var headerText = ScheduleCollectorSupport.NullIfWhiteSpace(field.ColumnHeading) ?? fieldName;
            var specTypeId = ScheduleCollectorSupport.GetFieldSpecTypeId(field);
            contexts.Add(new ColumnContext(
                new ScheduleRenderedColumn(
                    visibleColumnNumber,
                    headerText,
                    ScheduleCollectorSupport.BuildFieldKey(doc, field, fieldName),
                    fieldName,
                    fieldIndex
                ) {
                    Parameter = new ScheduleFieldParameterDescriptor(
                        new ParameterDefinitionDescriptor(
                            ScheduleCollectorSupport.BuildFieldIdentity(doc, field, fieldName),
                            null,
                            ScheduleCollectorSupport.GetFieldSpecTypeKey(field),
                            null,
                            null,
                            null
                        ),
                        ScheduleCollectorSupport.GetFieldTypeName(field)
                    ),
                    IsCalculated = field.IsCalculatedField,
                    IsCombinedParameter = field.IsCombinedParameterField
                },
                field,
                fieldName,
                headerText,
                specTypeId,
                ScheduleCollectorSupport.BuildEffectiveUnits(doc, bodySection, visibleColumnNumber, field, specTypeId),
                ScheduleCollectorSupport.GetMultipleValueTexts(field),
                ScheduleCollectorSupport.IsComparableField(field) && field.HasSchedulableField
            ));
            visibleColumnNumber++;
        }

        return contexts;
    }

    private static List<ScheduleRenderedRow> ResolveRowBindings(
        Document doc,
        IReadOnlyList<ScheduleRenderedRow> rows,
        IReadOnlyList<ColumnContext> contexts,
        IReadOnlyList<Element> subjectElements,
        ScheduleParameterResolutionCache resolutionCache,
        bool itemized
    ) {
        var bindingColumns = contexts
            .Select(context => new ScheduleBindingResolver.BindingColumn(
                context.Column.ColumnNumber,
                context.Field,
                context.FieldName,
                MeasuredUnitReader.Read(context.EffectiveUnits, context.SpecTypeId)
            ))
            .ToList();
        var subjectElementsById = subjectElements.ToDictionary(element => element.Id.Value());
        return rows
            .Select(row => {
                if (row.ResolutionStatus != ScheduleRenderedRowSubjectResolutionStatus.Bound)
                    return row;

                var boundElements = row.SubjectIds
                    .Select(subjectId => subjectElementsById.GetValueOrDefault(subjectId))
                    .Where(element => element != null)
                    .Cast<Element>()
                    .ToList();
                return boundElements.Count == 0
                    ? row
                    : row with {
                        Bindings = ScheduleBindingResolver.ResolveRow(doc, bindingColumns, boundElements, resolutionCache, itemized && boundElements.Count > 1)
                    };
            })
            .ToList();
    }

    private static List<SubjectContext> CollectSubjectContexts(
        Document doc,
        IReadOnlyList<ColumnContext> contexts,
        IReadOnlyList<Element> subjectElements,
        IReadOnlyList<ScheduleRenderedSubject> subjects,
        ScheduleParameterResolutionCache resolutionCache
    ) {
        var subjectsById = subjects.ToDictionary(subject => subject.SubjectId);
        return subjectElements
            .Select(element => {
                if (!subjectsById.TryGetValue(element.Id.Value(), out var subject))
                    return null;

                var parameterSources = ScheduleCollectorSupport.CollectParameterSourceElements(doc, element);
                var valuesByColumn = new Dictionary<int, SubjectComparableValue>();
                foreach (var context in contexts) {
                    var comparableValue = ScheduleCollectorSupport.ReadFieldComparableValue(
                        doc,
                        element,
                        context.Field.FieldType == ScheduleFieldType.ElementType ? parameterSources.OfType<ElementType>().Cast<Element>().ToList() : parameterSources,
                        context.Field,
                        context.FieldName,
                        context.SpecTypeId,
                        context.EffectiveUnits,
                        resolutionCache
                    );
                    if (comparableValue.TextValues.Count == 0 && comparableValue.RawDoubleValue == null)
                        comparableValue.TextValues.Add(string.Empty);

                    valuesByColumn[context.Column.ColumnNumber] =
                        new SubjectComparableValue(comparableValue.TextValues, comparableValue.RawDoubleValue);
                }

                return new SubjectContext(subject, valuesByColumn);
            })
            .Where(context => context != null)
            .Cast<SubjectContext>()
            .ToList();
    }

    private static List<CollectedRow> CollectRows(
        ViewSchedule schedule,
        TableSectionData bodySection,
        IReadOnlyList<ColumnContext> contexts,
        IReadOnlyDictionary<int, ColumnContext> contextByColumnNumber,
        IReadOnlyList<SubjectContext> subjectContexts
    ) {
        var rows = new List<CollectedRow>();
        var skippingLeadingHeaderRows = true;

        for (var rowNumber = bodySection.FirstRowNumber; rowNumber <= bodySection.LastRowNumber; rowNumber++) {
            var values = contexts
                .Select(context =>
                    ScheduleCollectorSupport.SafeGet(() =>
                        schedule.GetCellText(SectionType.Body, rowNumber, context.Column.ColumnNumber)) ?? string.Empty)
                .ToList();
            if (skippingLeadingHeaderRows) {
                var isLeadingHeaderRow =
                    IsHeaderLikeBodyRow(values, contexts)
                    || IsAllTextBodyRow(bodySection, contexts, rowNumber);
                if (isLeadingHeaderRow)
                    continue;

                skippingLeadingHeaderRows = false;
            }

            var rowKind = ClassifyRowKind(bodySection, contexts, rowNumber);
            var binding = BindRow(values, contexts, contextByColumnNumber, subjectContexts, rowKind, schedule.Definition.IsItemized);
            var mismatchIssues = binding.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.Unbound
                ? ExplainRowMismatch(rowNumber, values, contexts, contextByColumnNumber, subjectContexts)
                : null;
            rows.Add(new CollectedRow(
                new ScheduleRenderedRow(
                    rowNumber,
                    rowKind,
                    values,
                    binding.BindingKind,
                    binding.ResolutionStatus,
                    binding.ResolutionReason,
                    binding.SubjectIds,
                    mismatchIssues
                ),
                binding.ResolutionStatus
            ));
        }

        return rows;
    }

    private static bool VerifyMembership(ViewSchedule schedule, List<CollectedRow> rows, List<Element> subjects, List<RevitDataIssue> issues) {
        var data = rows.Where(item => item.Row.Kind == ScheduleRenderedRowKind.Data).Select(item => item.Row).ToList();
        if (data.Count == 0 || subjects.Count == 0) return false;
        var itemized = schedule.Definition.IsItemized;
        var ids = subjects.Select(element => element.Id.Value()).ToList();
        var assigned = data.SelectMany(row => row.SubjectIds).ToList();
        if (data.All(row => row.SubjectIds.Count > 0 && (!itemized || row.SubjectIds.Count == 1))
            && assigned.Count == ids.Count && ids.ToHashSet().SetEquals(assigned)) return false;

        Dictionary<int, long>? owners = null;
        if (itemized && data.Count == ids.Count) {
            try { owners = ReadIdentityColumn(schedule, data, subjects); }
            catch (Exception ex) { issues.Add(ScheduleCollectorSupport.Warning("ScheduleIdentityUnavailable", ex.Message, schedule.Name)); }
        }
        var singleGroup = !itemized && data.Count == 1 && schedule.Definition.GetSortGroupFieldCount() == 0;
        var complete = itemized && data.Count == ids.Count && ids.ToHashSet().SetEquals(assigned);
        for (var i = 0; i < rows.Count; i++) {
            var row = rows[i].Row;
            if (row.Kind != ScheduleRenderedRowKind.Data) continue;
            List<long> members = singleGroup ? ids : owners != null ? [owners[row.RowNumber]] : complete ? row.SubjectIds : [];
            if (members.Count == 0 || itemized && members.Count > 1)
                issues.Add(ScheduleCollectorSupport.Warning("ScheduleRowAmbiguous",
                    $"Row {row.RowNumber} has no unique membership. Add a distinguishing column to edit individual elements.", schedule.Name));
            var status = members.Count == 0 ? ScheduleRenderedRowSubjectResolutionStatus.Unbound : ScheduleRenderedRowSubjectResolutionStatus.Bound;
            rows[i] = new(row with {
                SubjectIds = members, ResolutionStatus = status,
                BindingKind = members.Count switch { 0 => ScheduleRenderedRowBindingKind.None, 1 => ScheduleRenderedRowBindingKind.SingleSubject, _ => ScheduleRenderedRowBindingKind.MultipleSubjects },
                ResolutionReason = members.Count == 0 ? ScheduleRenderedRowSubjectResolutionReason.HeuristicMismatch : ScheduleRenderedRowSubjectResolutionReason.None,
                Issues = members.Count == 0 ? row.Issues : null
            }, status);
        }
        return itemized;
    }

    private static Dictionary<int, long>? ReadIdentityColumn(ViewSchedule schedule, List<ScheduleRenderedRow> rows, List<Element> subjects) {
        var doc = schedule.Document;
        if (doc.IsReadOnly) return null;
        var parameter = schedule.Definition.CategoryId == BuiltInCategory.OST_Rooms.ToElementId()
            ? BuiltInParameter.ROOM_NUMBER : BuiltInParameter.ALL_MODEL_MARK;
        var byValue = new Dictionary<string, long>(StringComparer.Ordinal);
        foreach (var element in subjects) {
            var value = element.get_Parameter(parameter)?.AsString();
            if (string.IsNullOrEmpty(value) || byValue.ContainsKey(value!)) return null;
            byValue.Add(value!, element.Id.Value());
        }
        using var sandbox = doc.IsModifiable ? null : DocumentSandbox.BeginRollback(doc, "Read schedule owners");
        using var probe = new SubTransaction(doc);
        _ = probe.Start();
        try {
            var view = (ViewSchedule)doc.GetElement(schedule.Duplicate(ViewDuplicateOption.Duplicate));
            var definition = view.Definition;
            var id = ((long)parameter).ToElementId();
            var field = definition.GetFieldOrder().Select(key => definition.GetField(key)).FirstOrDefault(candidate => candidate.ParameterId == id)
                ?? definition.AddField(ScheduleFieldType.Instance, id);
            field.IsHidden = false;
            doc.Regenerate();
            view.RefreshData();
            var body = view.GetTableData().GetSectionData(SectionType.Body);
            var column = body.FirstColumnNumber + Enumerable.Range(0, field.FieldIndex).Count(index => !definition.GetField(index).IsHidden);
            var owners = new Dictionary<int, long>();
            foreach (var row in rows) {
                var value = view.GetCellText(SectionType.Body, row.RowNumber, column);
                if (!byValue.TryGetValue(value, out var owner) || row.SubjectIds.Count > 0 && !row.SubjectIds.Contains(owner)) return null;
                owners.Add(row.RowNumber, owner);
                byValue.Remove(value);
            }
            return owners;
        } finally {
            _ = probe.RollBack();
        }
    }

    private static List<ScheduleRenderedCellIssue> ExplainRowMismatch(
        int rowNumber,
        IReadOnlyList<string> values,
        IReadOnlyList<ColumnContext> contexts,
        IReadOnlyDictionary<int, ColumnContext> contextByColumnNumber,
        IReadOnlyList<SubjectContext> subjectContexts
    ) {
        const int maxIssuesPerRow = 5;
        const int maxSampleTexts = 3;
        var issues = new List<ScheduleRenderedCellIssue>();

        for (var i = 0; i < contexts.Count && i < values.Count && issues.Count < maxIssuesPerRow; i++) {
            var context = contexts[i];
            var normalizedValue = ScheduleCollectorSupport.NormalizeCellText(values[i]);
            if (!context.IsComparable
                || string.IsNullOrWhiteSpace(normalizedValue)
                || context.MultipleValueTexts.Contains(normalizedValue))
                continue;

            var subjectsWithColumn = subjectContexts
                .Where(subject => subject.ValuesByColumn.ContainsKey(context.Column.ColumnNumber))
                .ToList();
            if (subjectsWithColumn.Count == 0)
                continue;

            var rowValue = new ComparableRowValue(context.Column.ColumnNumber, normalizedValue, true);
            var matchCount = subjectsWithColumn.Count(subject =>
                MatchesComparableValue(contextByColumnNumber, rowValue, subject.ValuesByColumn[context.Column.ColumnNumber]));
            if (matchCount != 0)
                continue;

            var samples = subjectsWithColumn
                .SelectMany(subject => subject.ValuesByColumn[context.Column.ColumnNumber].TextValues)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Take(maxSampleTexts)
                .ToList();
            issues.Add(new ScheduleRenderedCellIssue(
                rowNumber,
                context.Column.ColumnNumber,
                context.Column.FieldName,
                context.Column.HeaderText,
                "RowBindingColumnMismatch",
                $"cell='{normalizedValue}' matched 0 of {subjectsWithColumn.Count} subject(s); subject texts: [{string.Join(" | ", samples)}]"
            ));
        }

        return issues;
    }

    private static RowBindingResult BindRow(
        IReadOnlyList<string> values,
        IReadOnlyList<ColumnContext> contexts,
        IReadOnlyDictionary<int, ColumnContext> contextByColumnNumber,
        IReadOnlyList<SubjectContext> subjectContexts,
        ScheduleRenderedRowKind rowKind,
        bool itemized
    ) {
        if (rowKind != ScheduleRenderedRowKind.Data) {
            return new RowBindingResult(
                ScheduleRenderedRowBindingKind.None,
                ScheduleRenderedRowSubjectResolutionStatus.NotApplicable,
                ScheduleRenderedRowSubjectResolutionReason.NonDataRow,
                []
            );
        }

        if (values.Count != contexts.Count) {
            return new RowBindingResult(
                ScheduleRenderedRowBindingKind.None,
                ScheduleRenderedRowSubjectResolutionStatus.NonBindable,
                ScheduleRenderedRowSubjectResolutionReason.NoComparableValues,
                []
            );
        }

        if (subjectContexts.Count == 0) {
            return new RowBindingResult(
                ScheduleRenderedRowBindingKind.None,
                ScheduleRenderedRowSubjectResolutionStatus.NonBindable,
                ScheduleRenderedRowSubjectResolutionReason.NoVisibleSubjects,
                []
            );
        }

        var subjectValueColumns = subjectContexts
            .SelectMany(subject => subject.ValuesByColumn.Keys)
            .ToHashSet();
        var comparableValues = values
            .Select((value, index) => {
                var normalizedValue = ScheduleCollectorSupport.NormalizeCellText(value);
                return new ComparableRowValue(
                    contexts[index].Column.ColumnNumber,
                    normalizedValue,
                    contexts[index].IsComparable
                    && subjectValueColumns.Contains(contexts[index].Column.ColumnNumber)
                    && (normalizedValue.Length == 0 ? itemized : !contexts[index].MultipleValueTexts.Contains(normalizedValue))
                );
            })
            .Where(value => value.IsComparable)
            .ToList();
        if (comparableValues.Count == 0) {
            return new RowBindingResult(
                ScheduleRenderedRowBindingKind.None,
                ScheduleRenderedRowSubjectResolutionStatus.NonBindable,
                ScheduleRenderedRowSubjectResolutionReason.NoComparableValues,
                []
            );
        }

        var matchedSubjectIds = subjectContexts
            .Where(subject =>
                comparableValues.All(value =>
                    subject.ValuesByColumn.TryGetValue(value.ColumnNumber, out var subjectValue)
                    && MatchesComparableValue(contextByColumnNumber, value, subjectValue)))
            .Select(subject => subject.Subject.SubjectId)
            .Distinct()
            .ToList();

        return matchedSubjectIds.Count switch {
            0 => new RowBindingResult(
                ScheduleRenderedRowBindingKind.None,
                ScheduleRenderedRowSubjectResolutionStatus.Unbound,
                ScheduleRenderedRowSubjectResolutionReason.HeuristicMismatch,
                []
            ),
            1 => new RowBindingResult(
                ScheduleRenderedRowBindingKind.SingleSubject,
                ScheduleRenderedRowSubjectResolutionStatus.Bound,
                ScheduleRenderedRowSubjectResolutionReason.None,
                matchedSubjectIds
            ),
            _ => new RowBindingResult(
                ScheduleRenderedRowBindingKind.MultipleSubjects,
                ScheduleRenderedRowSubjectResolutionStatus.Bound,
                ScheduleRenderedRowSubjectResolutionReason.None,
                matchedSubjectIds
            )
        };
    }

    private static bool IsHeaderLikeBodyRow(
        IReadOnlyList<string> values,
        IReadOnlyList<ColumnContext> contexts,
        bool requireAtLeastOneValue = true
    ) {
        if (values.Count != contexts.Count)
            return false;

        var matchedCount = 0;
        for (var i = 0; i < contexts.Count; i++) {
            var rowValue = ScheduleCollectorSupport.NormalizeCellText(values[i]);
            var headerValue = ScheduleCollectorSupport.NormalizeCellText(contexts[i].HeaderText);
            if (!string.Equals(rowValue, headerValue, StringComparison.Ordinal))
                return false;
            matchedCount++;
        }

        return !requireAtLeastOneValue || matchedCount != 0;
    }

    private static ScheduleRenderedRowKind ClassifyRowKind(
        TableSectionData bodySection,
        IReadOnlyList<ColumnContext> contexts,
        int rowNumber
    ) => IsAllTextBodyRow(bodySection, contexts, rowNumber)
        ? ScheduleRenderedRowKind.GroupFooter
        : ScheduleRenderedRowKind.Data;

    private static bool IsAllTextBodyRow(
        TableSectionData bodySection,
        IReadOnlyList<ColumnContext> contexts,
        int rowNumber
    ) {
        if (contexts.Count == 0)
            return false;

        foreach (var context in contexts) {
            var cellType =
                ScheduleCollectorSupport.SafeGet(() => bodySection.GetCellType(rowNumber, context.Column.ColumnNumber));
            if (cellType != CellType.Text)
                return false;
        }

        return true;
    }

    private static BindingSummary SummarizeBinding(
        IReadOnlyList<CollectedRow> rows
    ) {
        var notApplicableRowCount = rows.Count(row =>
            row.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.NotApplicable);
        var nonBindableRowCount = rows.Count(row =>
            row.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.NonBindable);
        var bindableRowCount = rows.Count(row =>
            row.ResolutionStatus is ScheduleRenderedRowSubjectResolutionStatus.Unbound
                or ScheduleRenderedRowSubjectResolutionStatus.Bound);
        var boundRowCount = rows.Count(row =>
            row.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.Bound);
        var unboundRowCount = rows.Count(row =>
            row.ResolutionStatus == ScheduleRenderedRowSubjectResolutionStatus.Unbound);
        var bindingStatus = bindableRowCount == 0 || boundRowCount == 0
            ? ScheduleRenderedBindingStatus.None
            : boundRowCount == bindableRowCount
            ? ScheduleRenderedBindingStatus.Complete
            : ScheduleRenderedBindingStatus.Partial;

        return new BindingSummary(
            bindingStatus,
            notApplicableRowCount,
            nonBindableRowCount,
            bindableRowCount,
            boundRowCount,
            unboundRowCount
        );
    }

    private static bool MatchesComparableValue(
        IReadOnlyDictionary<int, ColumnContext> contextByColumnNumber,
        ComparableRowValue rowValue,
        SubjectComparableValue subjectValue
    ) {
        if (subjectValue.TextValues.Contains(rowValue.Value))
            return true;

        if (!contextByColumnNumber.TryGetValue(rowValue.ColumnNumber, out var context)
            || subjectValue.RawDoubleValue == null)
            return false;

        return TryParseRowDouble(context, rowValue.Value, out var parsedValue)
               && NearlyEquals(parsedValue, subjectValue.RawDoubleValue.Value);
    }

    private static bool TryParseRowDouble(
        ColumnContext context,
        string rowValue,
        out double parsedValue
    ) {
        if (context.SpecTypeId == null || context.SpecTypeId.Empty()) {
            parsedValue = default;
            return false;
        }

        if (context.SpecTypeId == SpecTypeId.Number)
            return double.TryParse(
                rowValue,
                NumberStyles.Float | NumberStyles.AllowThousands,
                CultureInfo.InvariantCulture,
                out parsedValue)
                   || double.TryParse(
                       rowValue,
                       NumberStyles.Float | NumberStyles.AllowThousands,
                       CultureInfo.CurrentCulture,
                       out parsedValue);

        if (!UnitUtils.IsMeasurableSpec(context.SpecTypeId) || context.EffectiveUnits == null) {
            parsedValue = default;
            return false;
        }

        return UnitValueResolver.TryParse(context.EffectiveUnits, context.SpecTypeId, rowValue, out parsedValue);
    }

    private static bool NearlyEquals(double left, double right) {
        var scale = Math.Max(1d, Math.Max(Math.Abs(left), Math.Abs(right)));
        return Math.Abs(left - right) <= scale * 1e-6;
    }

    private static bool TryAddResolvedSchedule(
        List<ViewSchedule> schedules,
        HashSet<long> seenIds,
        ViewSchedule? schedule,
        List<RevitDataIssue> issues,
        string notFoundCode,
        string notFoundMessage,
        string elementName
    ) {
        if (schedule == null || schedule.IsTemplate) {
            issues.Add(ScheduleCollectorSupport.Warning(notFoundCode, notFoundMessage, elementName));
            return false;
        }

        if (seenIds.Add(schedule.Id.Value()))
            schedules.Add(schedule);

        return true;
    }

    private sealed record QueryResolution(
        ScheduleQueryKind QueryKind,
        int RequestedScheduleCount,
        List<ViewSchedule> Schedules
    );

    private sealed record ColumnContext(
        ScheduleRenderedColumn Column,
        ScheduleField Field,
        string FieldName,
        string HeaderText,
        ForgeTypeId? SpecTypeId,
        Units? EffectiveUnits,
        HashSet<string> MultipleValueTexts,
        bool IsComparable
    );

    private sealed record SubjectContext(
        ScheduleRenderedSubject Subject,
        Dictionary<int, SubjectComparableValue> ValuesByColumn
    );

    private sealed record ComparableRowValue(
        int ColumnNumber,
        string Value,
        bool IsComparable
    );

    private sealed record RowBindingResult(
        ScheduleRenderedRowBindingKind BindingKind,
        ScheduleRenderedRowSubjectResolutionStatus ResolutionStatus,
        ScheduleRenderedRowSubjectResolutionReason ResolutionReason,
        List<long> SubjectIds
    );

    private sealed record CollectedRow(
        ScheduleRenderedRow Row,
        ScheduleRenderedRowSubjectResolutionStatus ResolutionStatus
    );

    private sealed record BindingSummary(
        ScheduleRenderedBindingStatus BindingStatus,
        int NotApplicableRowCount,
        int NonBindableRowCount,
        int BindableRowCount,
        int BoundRowCount,
        int UnboundRowCount
    );

    private sealed record SubjectComparableValue(
        HashSet<string> TextValues,
        double? RawDoubleValue
    );
}
