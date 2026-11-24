using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.FamDocument.SetValue;
using Pe.Revit.Extensions.FamManager;
using Pe.Revit.Extensions.FamParameter;
using Pe.Revit.FamilyFoundry.Capture;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.FamilyFoundry.Reconcile;

/// <summary>
/// A nonexecutable preview for a family document. Formula interpretation uses rolled-back native transactions;
/// <see cref="Original"/> is the captured evidence. Apply recomputes from intent and verifies <see cref="PlanHash"/>.
/// </summary>
public sealed record FamilyPreview(
    FamilyModel Original,
    string PlanHash,
    IReadOnlyList<FamilyChange> Changes,
    IReadOnlyList<FamilyModelDiagnostic> Diagnostics,
    IReadOnlyList<string> RunEffects,
    string? ObservedParametersDigest,
    IReadOnlyList<string> ObservedResourceIds);

public static class FamilyPlanningExtensions {
    /// <summary>
    /// Previews a patch against a family document. Native formula interpretation is rollback-only, and the returned
    /// original capture is evidence. Apply with <see cref="ReconcileFamily"/> recomputes and checks the expected hash.
    /// </summary>
    public static FamilyPreview PreviewFamily(this Document familyDocument, FamilyPatch patch,
        ExecutionOptions? executionOptions = null, Func<Document, FamilySharedParameterSource>? sharedSource = null) {
        using var source = sharedSource?.Invoke(familyDocument) ?? new FamilySharedParameterSource(familyDocument);
        var prepared = FamilyPreparation.Prepare(familyDocument, patch, executionOptions ?? new ExecutionOptions(), source);
        return new FamilyPreview(prepared.Original, prepared.Plan?.PlanHash ?? string.Empty,
            prepared.Plan?.Changes ?? [], prepared.Diagnostics.Concat(prepared.Plan?.Refusals ?? []).ToList(), prepared.Plan?.RunEffects ?? [],
            source.ObservedParametersDigest, source.ObservedResourceIds.OrderBy(id => id, StringComparer.Ordinal).ToList());
    }
}

internal sealed record PreparedFamily(
    FamilyModel Original,
    FamilyPatch EffectivePatch,
    FamilyModel? Desired,
    FamilyPlan? Plan,
    IReadOnlyList<FamilyModelDiagnostic> Diagnostics);

internal static class FamilyPreparation {
    internal static PreparedFamily Prepare(Document document, FamilyPatch authoredPatch, ExecutionOptions executionOptions,
        FamilySharedParameterSource source, Func<Document, FamilyModel>? capture = null,
        IDictionary<(string Parameter, string Formula), string>? formulaCache = null) {
        var original = (capture ?? FamilyModelCaptureExtensions.CaptureFamilyModel)(document);
        return Prepare(document, authoredPatch, executionOptions, source, original, formulaCache);
    }

    internal static PreparedFamily Prepare(Document document, FamilyPatch authoredPatch, ExecutionOptions executionOptions,
        FamilySharedParameterSource source, FamilyModel original,
        IDictionary<(string Parameter, string Formula), string>? formulaCache = null) {
        var patch = new FamilyPatch { Select = authoredPatch.Select, Run = authoredPatch.Run, Patch = authoredPatch.ResolveParameterRules(original) };
        var parsed = FamilyReconciler.Desired(original, patch);
        if (parsed.Value is null || parsed.Diagnostics.Count > 0)
            return new PreparedFamily(original, patch, null, null, parsed.Diagnostics);

        var desired = ResolveNativeFormulas(source.Resolve(parsed.Value, patch.Patch), document, formulaCache);
        IReadOnlyList<FamilyModelDiagnostic> diagnostics = SharedTooltipDiagnostics(original, desired, authoredPatch.Patch)
            .Concat(GroupedIdentityDiagnostics(document, original, desired, authoredPatch.Patch)).ToList();
        if (diagnostics.Count == 0)
            diagnostics = FamilyModelUnitValidation.Validate(desired, patch.Patch, source.GetDefinition);
        if (diagnostics.Count > 0)
            return new PreparedFamily(original, patch, desired, null, diagnostics);

        var plan = FamilyReconciler.Reconcile(desired, original, UnitResolvers.Revit(document), authoredPatch.Run,
            source.GetDefinition, patch.Patch, source.ResolvedDefinitions, executionOptions);
        var (copyEffects, copyRefusals) = SourceFormulaCrossings(document, desired, plan, patch.Patch);
        if (copyRefusals.Count > 0)
            return new PreparedFamily(original, patch, desired, null, copyRefusals);
        if (copyEffects.Count > 0) plan = plan with { RunEffects = plan.RunEffects.Concat(copyEffects).ToList() };
        if (UncarriedValues(document, plan) is { Count: > 0 } uncarried) plan = plan with { RunEffects = plan.RunEffects.Concat(uncarried).ToList() };
        return new PreparedFamily(original, patch, desired, plan, []);
    }

    /// <summary>
    ///     Every value apply will leave uncarried for want of a mappingUnit, named as apply names it: the plan's own NormalizeParamSources runs here
    ///     in one rolled-back transaction and its Reports are the preview's. One judge, so an existing destination's blank types, every ranked source
    ///     and each kept source come out as the receipt has them (ReconcileFamily de-dupes the two exactly). Only a plan where some mapping could need
    ///     a unit (NormalizeParamSources.CouldNeedUnit) pays for the dry run.
    /// </summary>
    private static IReadOnlyList<string> UncarriedValues(Document document, FamilyPlan plan) {
        if (plan.Queue.Operations.OfType<Operations.NormalizeParamSources>().SingleOrDefault() is not { } normalization ||
            !normalization.CouldNeedUnit(document.FamilyManager)) return [];
        Transaction? transaction = null;
        SubTransaction? subTransaction = null;
        try {
            if (document.IsModifiable) { subTransaction = new SubTransaction(document); subTransaction.Start(); }
            else { transaction = new Transaction(document, "Preview uncarried values"); transaction.Start(); }
            _ = normalization.Execute(new FamilyDocument(document), new FamilyProcessingContext { FamilyName = document.Title }, new OperationContext());
            return normalization.Reports.ToList();
        } catch (Exception) {
            return []; // apply meets the same failure and refuses the family by its own message
        } finally {
            subTransaction?.RollBack();
            transaction?.RollBack();
            subTransaction?.Dispose();
            transaction?.Dispose();
        }
    }

    private static IReadOnlyList<FamilyModelDiagnostic> SharedTooltipDiagnostics(FamilyModel current, FamilyModel desired, JObject authored) {
        var diagnostics = new List<FamilyModelDiagnostic>();
        foreach (var parameter in (authored["parameters"] as JObject)?.Properties() ?? [])
            if (parameter.Value is JObject fields && fields["tooltip"] is { Type: not JTokenType.Null } tooltip &&
                current.Parameters.TryGetValue(parameter.Name, out var existing) && existing.Shared == true &&
                desired.Parameters.TryGetValue(parameter.Name, out var target) && target.Shared == true &&
                existing.SharedGuid == target.SharedGuid &&
                !string.Equals(existing.Tooltip, (string?)tooltip, StringComparison.Ordinal)) {
                var unreadable = current.Unmodeled.Any(fact => fact.Reason == UnmodeledReason.ParameterMetadataUnreadable &&
                    fact.Path == $"$.parameters.{parameter.Name}.tooltip");
                diagnostics.Add(new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.SharedTooltipUnsupported,
                    $"$.parameters.{parameter.Name}.tooltip", unreadable
                        ? $"Explicit tooltip for existing shared parameter '{parameter.Name}' cannot be verified because its native tooltip could not be read."
                        : $"Explicit tooltip for existing shared parameter '{parameter.Name}' is '{(string?)tooltip}', but its captured native tooltip is '{existing.Tooltip ?? ""}'. Shared tooltip replacement is unsupported."));
            }
        return diagnostics;
    }

    /// <summary>
    ///     A shared parameter changing identity (another GUID, or back to a family parameter) leaves through
    ///     <c>FamilyManager.ReplaceParameter(shared → family)</c> (NormalizeParameter.cs ReplaceDefinition). When the parameter drives a
    ///     grouped element (a nested member of an array) or labels an array, Revit refuses that edit at commit: "Changes to groups are allowed
    ///     only in group edit mode" (native, domains-guid hold 2026-09-18; the same hop converged once the array was removed). Refusing here
    ///     makes preview and apply agree instead of apply failing after a clean preview.
    /// </summary>
    private static IReadOnlyList<FamilyModelDiagnostic> GroupedIdentityDiagnostics(Document document, FamilyModel current, FamilyModel desired, JObject authored) {
        var diagnostics = new List<FamilyModelDiagnostic>();
        foreach (var name in (authored["parameters"] as JObject)?.Properties().Where(p => p.Value is JObject).Select(p => p.Name) ?? []) {
            if (!current.Parameters.TryGetValue(name, out var existing) || existing.Shared != true ||
                !desired.Parameters.TryGetValue(name, out var target) || target.Shared != false && target.SharedGuid == existing.SharedGuid) continue;
            if (document.FamilyManager.FindParameter(name) is not { } parameter) continue;
            var grouped = parameter.AssociatedParameters.Cast<Parameter>()
                .Where(slot => slot.Element?.GroupId is { } group && group != ElementId.InvalidElementId)
                .Select(slot => $"{slot.Element.Name}.{slot.Definition.Name}").Distinct(StringComparer.Ordinal).ToList();
            var arrays = parameter.AssociatedArrays(new FamilyDocument(document)).Count();
            if (grouped.Count == 0 && arrays == 0) continue;
            diagnostics.Add(new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.IdentityChangeThroughGroup,
                $"$.parameters.{name}.{(target.Shared == false ? "shared" : "sharedGuid")}",
                $"Shared parameter '{name}' cannot change identity natively while it drives grouped array members" +
                $"{(grouped.Count == 0 ? "" : $" ({string.Join(", ", grouped)})")}{(arrays == 0 ? "" : $" or labels {arrays} array(s)")}; Revit allows that edit only in group edit mode."));
        }
        return diagnostics;
    }

    /// <summary>
    ///     Source cleanup (NormalizeParamSources → TransferAndRemoveParameter) carries each removed source's formula to its destination. One
    ///     that cannot cross (<see cref="FamilyFormulaCopy.Blocker" />, or Revit refuses it) is dropped, named here as a run effect, and each
    ///     type's value is carried by the mapping's strategy instead. It runs as apply would, in one rolled-back transaction, so a value the
    ///     strategy cannot carry refuses here, naming the value and the type, before any effect.
    /// </summary>
    private static (List<string> Effects, List<FamilyModelDiagnostic> Refusals) SourceFormulaCrossings(
        Document document, FamilyModel desired, FamilyPlan plan, JObject authored) {
        var effects = new List<string>();
        var refusals = new List<FamilyModelDiagnostic>();
        var fm = document.FamilyManager;
        var authoredNames = (authored["parameters"] as JObject)?.Properties().Select(p => p.Name).ToHashSet(StringComparer.Ordinal) ?? [];
        ForgeTypeId? Spec(FamilyModelParameter wanted) => wanted.SharedSpecId is { } specId ? new ForgeTypeId(specId)
            : wanted.DataType is { } dataType ? Operations.SetParamMetadata.Spec(dataType) : null;
        // A destination of another data type steps aside and is its own first source (NormalizeParamSources), so its formula is judged too.
        bool Retyped(string key, FamilyModelParameter wanted) => fm.FindParameter(key) is { } have && !have.IsBuiltInParameter() &&
            Spec(wanted) is { } spec && have.Definition.GetDataType() != spec;
        var work = plan.Changes.Where(c => c.Section == "parameters.sources" && desired.Parameters.TryGetValue(c.Key, out var wanted) && wanted.Formula is null)
            .Select(c => (Change: c, Sources: ((c.Before as IReadOnlyDictionary<string, FamilyModelParameter>)?.Keys ?? [])
                .Where(name => (name != c.Key || Retyped(c.Key, desired.Parameters[c.Key])) && !authoredNames.Contains(name) &&
                               fm.FindParameter(name) is { } from && !from.IsBuiltInParameter() && !string.IsNullOrEmpty(from.Formula))
                .OrderBy(name => name == c.Key ? 0 : 1).Select(name => (Name: name, Parameter: fm.FindParameter(name)!)).ToList()))
            .Where(w => w.Sources.Count > 0).ToList();
        if (work.Count == 0) return (effects, refusals);
        Transaction? transaction = null;
        SubTransaction? subTransaction = null;
        try {
            if (document.IsModifiable) { subTransaction = new SubTransaction(document); subTransaction.Start(); }
            else { transaction = new Transaction(document, "Preview source formulas"); transaction.Start(); }
            foreach (var (change, sources) in work) {
                var wanted = desired.Parameters[change.Key];
                var target = fm.FindParameter(change.Key);
                if (target is not null && Retyped(change.Key, wanted)) {
                    FamilyDocumentNormalizeParameter.StepAside(fm, target);
                    target = null;
                }
                var targetSpec = target?.Definition.GetDataType() ?? Spec(wanted);
                if (targetSpec is null) continue;
                var strategy = (wanted.MappingStrategy ?? MappingStrategy.CoerceByStorageType).ToString();
                // FamilyModelUnitValidation already refused a declared unit that is not one of this spec's.
                var unit = wanted.MappingUnit is { } symbol ? MappingUnit.Resolve(targetSpec, symbol) : null;
                foreach (var (name, from) in sources) {
                    if (!string.IsNullOrEmpty(target?.Formula)) break; // the destination's own formula wins; nothing is copied
                    if (target is not null && FamilyFormulaCopy.IsExactAliasOf(fm.Parameters, from, target)) continue;
                    target ??= fm.AddParameter(change.Key, GroupTypeId.General, targetSpec, wanted.IsInstance ?? false);
                    var blocker = FamilyFormulaCopy.Blocker(fm.Parameters, from.Formula, from.Definition.GetDataType(), targetSpec, target.IsInstance);
                    if (blocker is null)
                        try { fm.SetFormula(target, from.Formula); continue; }
                        catch (Autodesk.Revit.Exceptions.ApplicationException) { blocker = FamilyFormulaCopy.NativeRefusal; }
                    // A value needing a unit is named by UncarriedValues, as apply's value transfer names it; only refusals are judged here.
                    var (carried, _) = FamilyFormulaCopy.Carry(new FamilyDocument(document), from, name, target, strategy, keep: true, unit);
                    if (carried.Count > 0)
                        refusals.AddRange(carried.Select(refusal => new FamilyModelDiagnostic(FamilyModelDiagnosticCodes.ValueNotCoercible,
                            $"$.parameters.{change.Key}.wasNamed", refusal)));
                    else effects.Add(FamilyFormulaCopy.DroppedNote(from.Formula, name, change.Key, blocker, strategy));
                }
            }
        } finally {
            subTransaction?.RollBack();
            transaction?.RollBack();
            subTransaction?.Dispose();
            transaction?.Dispose();
        }
        return (effects, refusals);
    }

    /// <summary>Ask Revit to canonicalize formulas without retaining document mutation.</summary>
    internal static FamilyModel ResolveNativeFormulas(FamilyModel desired, Document document,
        IDictionary<(string Parameter, string Formula), string>? cache = null) {
        var fm = document.FamilyManager;
        var pending = desired.Parameters.Where(p => p.Value.Formula is not null)
            .Select(p => (p.Key, p.Value, Target: fm.FindParameter(p.Key)))
            .Where(p => p.Target is not null && p.Target.Formula != p.Value.Formula).ToList();
        if (pending.Count == 0) return desired;
        var json = JObject.Parse(FamilyModelJson.Serialize(desired));
        var reused = false;
        if (cache is not null) {
            foreach (var (name, parameter, _) in pending.ToList())
                if (cache.TryGetValue((name, parameter.Formula!), out var canonical)) {
                    json["parameters"]![name]!["formula"] = canonical;
                    pending.RemoveAll(p => p.Key == name);
                    reused = true;
                }
            if (pending.Count == 0) return reused ? FamilyModelJson.Parse(json.ToString()).Value! : desired;
        }
        Transaction? transaction = null;
        SubTransaction? subTransaction = null;
        var started = false;
        try {
            if (document.IsModifiable) { subTransaction = new SubTransaction(document); subTransaction.Start(); }
            else { transaction = new Transaction(document, "Interpret family formulas"); transaction.Start(); }
            started = true;
            // A template can start with no family type (Mechanical Equipment does), and Revit refuses SetFormula without a
            // current one ("There is no valid family type"). This type lives only inside the rollback below, so a fresh
            // build needs no caller-made seed type and keeps none.
            if (fm.CurrentType is null) _ = fm.NewType("formula interpretation");
            foreach (var (name, parameter, target) in pending) {
                if (FamilyModelValidator.FormulaNames(parameter.Formula!).Any(reference => fm.FindParameter(reference) is null)) continue;
                fm.SetFormula(target!, parameter.Formula);
                document.Regenerate();
                var canonical = target!.Formula ?? throw new InvalidOperationException($"Revit did not retain formula for '{name}'.");
                json["parameters"]![name]!["formula"] = canonical;
                if (cache is not null) cache[(name, parameter.Formula!)] = canonical;
            }
        } finally {
            if (started) {
                if (subTransaction is not null) subTransaction.RollBack();
                else transaction!.RollBack();
            }
            subTransaction?.Dispose();
            transaction?.Dispose();
        }
        return FamilyModelJson.Parse(json.ToString()).Value!;
    }
}
