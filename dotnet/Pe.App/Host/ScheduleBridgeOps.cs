using Autodesk.Revit.DB;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.DocumentData.Schedules;
using Pe.Revit.DocumentData.Schedules.Apply;
using Pe.Revit.Failures;
using Pe.Revit.DocumentData.Schedules.Runtime;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.SettingsRuntime.Json;
using Pe.Revit.SettingsRuntime.Json.ContractResolvers;
using Pe.Revit.SettingsRuntime.Modules;
using Pe.Revit.SettingsRuntime.Modules.Schedules;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.StorageRuntime.Modules;
using System.IO;
using Pe.Shared.RevitData.Schedules;
using SharedScheduleProfile = Pe.Shared.RevitData.Schedules.ScheduleProfile;

namespace Pe.App.Host;

/// <summary>Schedule definitions (capture one as a spec, apply a spec as a new schedule) and reviewed cell values (`schedule.cells.apply`).</summary>
internal static class ScheduleBridgeOps {
    [Op("schedule.capture", OpSubject.View, OpTouches.Metadata, Does = "Capture one schedule's definition (fields, sort/group, filters, header groups, view template) as a schedule spec. Never captures cell values.", Title = "Capture Schedule", Finds = ["schedule", "capture", "spec", "definition"], Cost = OpCost.Bounded)]
    private static ScheduleSpecCaptureData Capture(ScheduleSpecCaptureRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        if (!document.Value.TryGetUserSchedule(request.ScheduleId.ToElementId(), out var schedule))
            throw BridgeOperationExceptions.BadRequest($"Element id {request.ScheduleId} is not a schedule.");
        return new ScheduleSpecCaptureData(schedule.Name, CaptureSpec(schedule));
    }

    /// <summary>
    ///     The one reviewed-cell write edge. The domain compares every reviewed target against a fresh read inside its
    ///     transaction and answers per cell; a refused cell is an answer, never a reason to retry by parameter name.
    ///     The host journal seals this exact request as the step input before dispatch.
    /// </summary>
    [Op("schedule.cells.apply", OpSubject.Elements, OpTouches.Metadata, Internal = true, Does = "Write reviewed schedule cells by their exact reviewed bindings (target element id, parameter id, storage, read-only, hasValue, raw value) in one transaction. Stale, missing, blocked, or conflicting evidence refuses per cell; results keep the request cell index and each cell's own target index. CurrentBinding targets carry native element label, UniqueId, parameter name, instance/type scope and formatted before value for write review.", Title = "Apply Schedule Cells", Finds = ["schedule", "cells", "apply", "binding", "reviewed", "write"], Cost = OpCost.Mutation, Actor = OpActor.Any)]
    private static ScheduleCellApplyData ApplyCells(ScheduleCellApplyRequest request, ProjectDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        var target = document.Value;
        if (!request.DryRun && target.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The document is read-only.");
        EngineEdge.RequireReachableCentral(target);
        try { return target.ApplyReviewedScheduleCells(request, cancellationToken); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    [Op("schedule.apply", OpSubject.Document, OpTouches.Metadata, Internal = true, Does = "Create new schedules from saved specs and write a run receipt per member into its source pod. A batch runs in one Revit turn with a separate transaction per member.", Title = "Apply Schedule", Finds = ["schedule", "apply", "spec", "create", "receipt"], Cost = OpCost.Mutation, Actor = OpActor.Any)]
    private static ScheduleSpecApplyData Apply(ScheduleSpecApplyRequest request, ProjectDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        if (request.Items is { } items) {
            if (request.SpecJson is not null || request.Source is not null || items.Count == 0 || items.Any(item => item is null))
                throw BridgeOperationExceptions.BadRequest("Supply a non-empty list of schedule items by itself.");
            var outcomes = new List<ScheduleSpecApplyOutcome>(items.Count);
            foreach (var item in items) {
                cancellationToken.ThrowIfCancellationRequested();
                var mayHaveCommitted = false;
                try {
                    outcomes.Add(new(Applied: ApplySpec(document.Value, item.SpecJson, item.Source, commitRisk: value => mayHaveCommitted = value).Data));
                } catch (Exception exception) when (!mayHaveCommitted && exception is not OperationCanceledException) {
                    outcomes.Add(new(Error: exception.Message));
                }
            }
            return new(Items: outcomes);
        }
        if (request.SpecJson is null || request.Source is null)
            throw BridgeOperationExceptions.BadRequest("Supply a schedule spec and its source.");
        try {
            return new(ApplySpec(document.Value, request.SpecJson, request.Source).Data);
        } catch (JsonValidationException exception) {
            throw BridgeOperationExceptions.BadRequest(string.Join(Environment.NewLine, exception.ValidationErrors));
        }
    }

    /// <summary>The spec a capture writes: the authored profile plus the `$schema` that says what it is.</summary>
    internal static string CaptureSpec(ViewSchedule schedule) {
        var spec = JObject.Parse(JsonConvert.SerializeObject(schedule.CaptureAuthoredScheduleProfile(), RevitJsonFormatting.CreateRevitIndentedSettings()));
        spec.AddFirst(new JProperty("$schema", SettingsSchemaUrl.Path(ScheduleManagerSettingsRegistration.Profiles)));
        return spec.ToString(Formatting.Indented);
    }

    /// <summary>
    ///     The one apply edge for bridge ops: new schedule, then the run in the source pod. The profile is
    ///     read here from the exact JSON the run records, so the recorded input is what the engine consumed.
    /// </summary>
    internal static (ScheduleSpecAppliedData Data, ScheduleCreationResult Result) ApplySpec(Document document, string specJson, PodComposedSource composed, ScriptPodPreparationService? pods = null, Action<bool>? commitRisk = null) {
        var source = composed.Root;
        var (run, inputOutputs) = EngineEdge.StartRun(composed, new {
            operation = "schedule.apply",
            target = EngineEdge.RunTarget(document)
        }, specJson, pods: pods);
        var handled = new List<(bool IsError, string Message)>();
        var mayHaveCommitted = false;
        ScheduleCreationResult result;
        try {
            var spec = ModuleSettingsStorage<SharedScheduleProfile>.ReadPrepared(
                System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(source.BytesBase64)), specJson, $"{source.Id}:{source.Path}");
            EngineEdge.RequireReachableCentral(document);
            result = RevitDialogs.NoModal(handled, () => {
                using var transaction = new Transaction(document, $"Apply Schedule: {spec.Name}");
                _ = transaction.Start();
                // The verdict's other half: warnings are resolved and recorded here, never shown.
                var options = transaction.GetFailureHandlingOptions();
                _ = options.SetFailuresPreprocessor(PeToolsFailureHandling.CreatePreprocessor(handled));
                _ = options.SetClearAfterRollback(true);
                _ = options.SetForcedModalHandling(true);
                transaction.SetFailureHandlingOptions(options);
                var created = document.ApplyScheduleProfile(spec);
                // A commit may have landed even if the turn later fails to return a result.
                mayHaveCommitted = true;
                commitRisk?.Invoke(true);
                var status = transaction.Commit();
                if (status == TransactionStatus.RolledBack) {
                    mayHaveCommitted = false;
                    commitRisk?.Invoke(false);
                }
                if (status != TransactionStatus.Committed)
                    throw new InvalidOperationException($"Apply Schedule '{spec.Name}' did not commit. Revit posted: {string.Join("; ", handled.Where(h => h.IsError).Select(h => h.Message).DefaultIfEmpty("no message"))}");
                return created;
            });
        } catch (Exception exception) when (!mayHaveCommitted) {
            // No schedule committed. Preserve the original failure if the receipt cannot be saved.
            _ = PodRuns.SettleReceiptIn(run, PodReceipt.ForSource(source, "schedule.apply", null, PodRunOutcome.Failed, inputOutputs, exception.Message),
                EngineEdge.WarningsOutput(handled));
            throw;
        }
        var skipped = result.SkippedFields.Concat(result.SkippedSortGroups).Concat(result.SkippedFilters).Concat(result.SkippedHeaderGroups)
            .Concat(result.SkippedCalculatedFields.Select(f => $"Calculated field '{f.FieldName}' needs manual creation: {f.Guidance}"))
            .Concat(result.SkippedViewTemplate is { } template ? [$"View template: {template}"] : [])
            .Concat(result.FilterBySheetSkipped is { } sheet ? [$"Filter by sheet: {sheet}"] : [])
            .ToList();
        var resultJson = System.Text.Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(ResultReport(result), Formatting.Indented));
        var (receiptPath, unsaved) = PodRuns.SettleReceiptIn(run,
            PodReceipt.ForSource(source, "schedule.apply", null, PodRunOutcome.Succeeded, [.. inputOutputs, $"schedule:{result.Schedule.Id.Value()}"], null),
            [("result.json", resultJson), .. EngineEdge.WarningsOutput(handled)]);
        return (new ScheduleSpecAppliedData(result.Schedule.Id.Value(), result.ScheduleName, result.AppliedFields.Count, skipped,
            unsaved is null ? result.Warnings : [.. result.Warnings, unsaved], receiptPath), result);
    }

    private static object ResultReport(ScheduleCreationResult result) => new {
        result.ScheduleName,
        result.CategoryName,
        result.IsItemized,
        result.FilterBySheetApplied,
        result.FilterBySheetSkipped,
        AppliedFields = result.AppliedFields.Select(f => new { f.ParameterName, f.ColumnHeaderOverride, f.IsHidden, f.ColumnWidth, DisplayType = f.DisplayType.ToString() }).ToList(),
        result.SkippedFields,
        AppliedSortGroups = result.AppliedSortGroups.Select(sg => new { sg.FieldName, SortOrder = sg.SortOrder.ToString(), sg.ShowHeader, sg.ShowFooter, sg.ShowBlankLine }).ToList(),
        result.SkippedSortGroups,
        AppliedFilters = result.AppliedFilters.Select(f => new { f.FieldName, FilterType = f.FilterType.ToString(), f.Value, f.StorageType }).ToList(),
        result.SkippedFilters,
        result.AppliedHeaderGroups,
        result.SkippedHeaderGroups,
        CalculatedFields = result.SkippedCalculatedFields.Select(f => new { f.FieldName, f.CalculatedType, f.Guidance, f.PercentageOfField }).ToList(),
        result.AppliedViewTemplate,
        result.SkippedViewTemplate,
        result.Warnings
    };
}
