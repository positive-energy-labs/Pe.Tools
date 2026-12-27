using Autodesk.Revit.DB;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.DocumentData.Schedules;
using Pe.Revit.DocumentData.Schedules.Apply;
using Pe.Revit.Failures;
using Pe.Revit.DocumentData.Schedules.Runtime;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Operations;
using Pe.Revit.Public.Db;
using Pe.Revit.Scripting.Pods;
using Pe.Revit.SettingsRuntime.Json;
using Pe.Revit.SettingsRuntime.Json.ContractResolvers;
using Pe.Revit.SettingsRuntime.Modules;
using Pe.Revit.SettingsRuntime.Modules.Schedules;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.StorageRuntime.Modules;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Pe.Shared.RevitData.Schedules;
using SharedScheduleProfile = Pe.Shared.RevitData.Schedules.ScheduleProfile;

namespace Pe.App.Host;

internal static class ScheduleBridgeOps {
    [Op("schedule.capture", OpSubject.View, OpTouches.Metadata, Does = "Capture one schedule's definition (fields, sort/group, filters, header groups, view template) as a schedule spec. Never captures cell values.", Title = "Capture Schedule", Finds = ["schedule", "capture", "spec", "definition"], Cost = OpCost.Bounded)]
    private static ScheduleSpecCaptureData Capture(ScheduleSpecCaptureRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        if (!document.Value.TryGetUserSchedule(request.ScheduleId.ToElementId(), out var schedule))
            throw BridgeOperationExceptions.BadRequest($"Element id {request.ScheduleId} is not a schedule.");
        return new ScheduleSpecCaptureData(schedule.Name, CaptureSpec(schedule));
    }

    [Op("schedule.cells.apply", OpSubject.Elements, OpTouches.Metadata, Internal = true, Does = "Write reviewed schedule cells by their exact reviewed bindings (target element id, parameter id, storage, read-only, hasValue, raw value) in one transaction. Stale, missing, blocked, or conflicting evidence refuses per cell; results keep the request cell index and each cell's own target index. CurrentBinding targets carry native element label, UniqueId, parameter name, instance/type scope and formatted before value for write review.", Title = "Apply Schedule Cells", Finds = ["schedule", "cells", "apply", "binding", "reviewed", "write"], Cost = OpCost.Mutation)]
    private static ScheduleCellApplyData ApplyCells(ScheduleCellApplyRequest request, ProjectDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        var target = document.Value;
        if (!request.DryRun && target.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The document is read-only.");
        EngineEdge.RequireReachableCentral(target);
        try { return target.ApplyReviewedScheduleCells(request, cancellationToken); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    [Op("schedule.apply", OpSubject.Document, OpTouches.Metadata, Internal = true, Does = "Create new schedules from saved specs and write a run receipt per member into its source pod. A batch runs in one Revit turn with a separate transaction per member.", Title = "Apply Schedule", Finds = ["schedule", "apply", "spec", "create", "receipt"], Cost = OpCost.Mutation)]
    private static ScheduleSpecApplyData Apply(ScheduleSpecApplyRequest request, ProjectDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        if (request.Items is { } items) {
            if (request.SpecJson is not null || request.Source is not null || items.Count == 0 || items.Any(item => item is null))
                throw BridgeOperationExceptions.BadRequest("Supply a non-empty list of schedule items by itself.");
            return new(Items: ScheduleBatchApply.Run(items,
                (item, commitRisk) => ApplySpec(document.Value, item.SpecJson, item.Source, commitRisk: commitRisk).Data,
                cancellationToken));
        }
        if (request.SpecJson is null || request.Source is null)
            throw BridgeOperationExceptions.BadRequest("Supply a schedule spec and its source.");
        try {
            return new(ApplySpec(document.Value, request.SpecJson, request.Source).Data);
        } catch (JsonValidationException exception) {
            throw BridgeOperationExceptions.BadRequest(string.Join(Environment.NewLine, exception.ValidationErrors));
        }
    }

    internal static string CaptureSpec(ViewSchedule schedule) {
        var spec = JObject.Parse(JsonConvert.SerializeObject(schedule.CaptureAuthoredScheduleProfile(), RevitJsonFormatting.CreateRevitIndentedSettings()));
        spec.AddFirst(new JProperty("$schema", SettingsSchemaUrl.Path(ScheduleManagerSettingsRegistration.Profiles)));
        return spec.ToString(Formatting.Indented);
    }

    internal static (ScheduleSpecAppliedData Data, ScheduleCreationResult Result) ApplySpec(Document document, string specJson, PodComposedSource composed, ScriptPodPreparationService? pods = null, Action<bool>? commitRisk = null) {
        var source = composed.Root;
        var (run, inputOutputs) = EngineEdge.StartRun(composed, new JObject {
            ["operation"] = "schedule.apply",
            ["target"] = EngineEdge.RunTarget(document)
        }, specJson, pods: pods);
        var handled = new List<(bool IsError, string Message)>();
        var mayHaveCommitted = false;
        ScheduleCreationResult result;
        try {
            var spec = ModuleSettingsStorage<SharedScheduleProfile>.ReadPrepared(
                System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(source.BytesBase64)), specJson, $"{source.Id}:{source.Path}");
            EngineEdge.RequireReachableCentral(document);
            result = RevitDialogs.NoModal(handled, () => {
                using var transaction = DocumentTx.Begin(document, $"Apply Schedule: {spec.Name}", DocumentTx.RejectErrors);
                var created = document.ApplyScheduleProfile(spec);
                mayHaveCommitted = true;
                commitRisk?.Invoke(true);
                if (transaction.TryCommit().Status == DocumentTxStatus.RolledBack) {
                    mayHaveCommitted = false;
                    commitRisk?.Invoke(false);
                }
                _ = transaction.CommitOrThrow(handled);
                return created;
            });
        } catch (Exception exception) when (!mayHaveCommitted) {
            _ = PodRuns.SettleReceiptIn(run, PodReceipt.ForSource(source, "schedule.apply", null, PodRunOutcome.Failed, inputOutputs, exception.Message),
                EngineEdge.WarningsOutput(handled));
            throw;
        }
        var skipped = result.SkippedFields.Concat(result.SkippedSortGroups).Concat(result.SkippedFilters).Concat(result.SkippedHeaderGroups)
            .Concat(result.SkippedCalculatedFields.Select(f => $"Calculated field '{f.FieldName}' needs manual creation: {f.Guidance}"))
            .Concat(result.SkippedViewTemplate is { } template ? [$"View template: {template}"] : [])
            .Concat(result.FilterBySheetSkipped is { } sheet ? [$"Filter by sheet: {sheet}"] : [])
            .ToList();
        var resultJson = Encoding.UTF8.GetBytes(ResultReport(result).ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        var (receiptPath, unsaved) = PodRuns.SettleReceiptIn(run,
            PodReceipt.ForSource(source, "schedule.apply", null, PodRunOutcome.Succeeded, [.. inputOutputs, $"schedule:{result.Schedule.Id.Value()}"], null),
            [("result.json", resultJson), .. EngineEdge.WarningsOutput(handled)]);
        return (new ScheduleSpecAppliedData(result.Schedule.Id.Value(), result.ScheduleName, result.AppliedFields.Count, skipped,
            unsaved is null ? result.Warnings : [.. result.Warnings, unsaved], receiptPath), result);
    }

    private static JsonObject ResultReport(ScheduleCreationResult result) {
        static JsonArray Strings(IEnumerable<string> items) {
            var arr = new JsonArray();
            foreach (var item in items) arr.Add(item);
            return arr;
        }
        var appliedFields = new JsonArray();
        foreach (var f in result.AppliedFields) {
            appliedFields.Add(new JsonObject {
                ["ParameterName"] = f.ParameterName,
                ["ColumnHeaderOverride"] = f.ColumnHeaderOverride,
                ["IsHidden"] = f.IsHidden,
                ["ColumnWidth"] = f.ColumnWidth,
                ["DisplayType"] = f.DisplayType.ToString()
            });
        }
        var appliedSortGroups = new JsonArray();
        foreach (var sg in result.AppliedSortGroups) {
            appliedSortGroups.Add(new JsonObject {
                ["FieldName"] = sg.FieldName,
                ["SortOrder"] = sg.SortOrder.ToString(),
                ["ShowHeader"] = sg.ShowHeader,
                ["ShowFooter"] = sg.ShowFooter,
                ["ShowBlankLine"] = sg.ShowBlankLine
            });
        }
        var appliedFilters = new JsonArray();
        foreach (var f in result.AppliedFilters) {
            appliedFilters.Add(new JsonObject {
                ["FieldName"] = f.FieldName,
                ["FilterType"] = f.FilterType.ToString(),
                ["Value"] = f.Value,
                ["StorageType"] = f.StorageType
            });
        }
        var calculatedFields = new JsonArray();
        foreach (var f in result.SkippedCalculatedFields) {
            calculatedFields.Add(new JsonObject {
                ["FieldName"] = f.FieldName,
                ["CalculatedType"] = f.CalculatedType,
                ["Guidance"] = f.Guidance,
                ["PercentageOfField"] = f.PercentageOfField
            });
        }
        return new JsonObject {
            ["ScheduleName"] = result.ScheduleName,
            ["CategoryName"] = result.CategoryName,
            ["IsItemized"] = result.IsItemized,
            ["FilterBySheetApplied"] = result.FilterBySheetApplied,
            ["FilterBySheetSkipped"] = result.FilterBySheetSkipped,
            ["AppliedFields"] = appliedFields,
            ["SkippedFields"] = Strings(result.SkippedFields),
            ["AppliedSortGroups"] = appliedSortGroups,
            ["SkippedSortGroups"] = Strings(result.SkippedSortGroups),
            ["AppliedFilters"] = appliedFilters,
            ["SkippedFilters"] = Strings(result.SkippedFilters),
            ["AppliedHeaderGroups"] = Strings(result.AppliedHeaderGroups),
            ["SkippedHeaderGroups"] = Strings(result.SkippedHeaderGroups),
            ["CalculatedFields"] = calculatedFields,
            ["AppliedViewTemplate"] = result.AppliedViewTemplate,
            ["SkippedViewTemplate"] = result.SkippedViewTemplate,
            ["Warnings"] = Strings(result.Warnings)
        };
    }
}
