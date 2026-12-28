using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Public.Db;
using Pe.Revit.Parameters;
using Pe.Shared.RevitData.Families;
using Pe.Revit.Failures;
using Pe.Shared.RevitData;
using System.Globalization;

namespace Pe.Revit.DocumentData.Parameters;

public static class ParameterValueApplier {
    public const string DefaultTransactionName = "Pe Apply Parameter Values";

    public static ParameterValueApplyData Apply(Document document, ParameterValueApplyRequest request, List<string>? warnings = null) =>
        Run(document, request, request.DryRun ? ParameterEditPlan.Evidence.IfGiven : ParameterEditPlan.Evidence.Required, warnings);

    public static ParameterValueApplyData WriteWithoutEvidence(
        Document document, IReadOnlyList<ParameterValueEdit> edits, string? transactionName = null
    ) {
        if (document.IsReadOnly) throw new InvalidOperationException("The document is read-only.");
        return Run(document, new ParameterValueApplyRequest(edits, false, transactionName), ParameterEditPlan.Evidence.IfGiven);
    }

    private static ParameterValueApplyData Run(Document document, ParameterValueApplyRequest request, ParameterEditPlan.Evidence evidence, List<string>? warnings = null) {
        var edits = request.Edits ?? [];
        if (edits.Count > ParameterValueApplyBounds.MaxEditsPerCall)
            throw new ArgumentException(
                $"Edit count {edits.Count} exceeds the {ParameterValueApplyBounds.MaxEditsPerCall}-edit cap per call. Split the batch and retry.",
                nameof(request));
        var key = document.TryGetDocumentKey(out var identity) ? identity.Id : null;
        if (edits.Count == 0)
            return new ParameterValueApplyData(0, request.DryRun, [], DocumentKey: key);
        var groups = edits.Select(edit => (IReadOnlyList<ParameterValueEdit>)[edit]).ToList();
        if (request.DryRun) {
            var read = Flatten(ApplyGroups(document, groups, dryRun: true, evidence, request.Atomic, request.ExpectedDocumentKey));
            return new ParameterValueApplyData(0, true, read, Reach(document, read), key);
        }

        using var transaction = DocumentTx.Begin(
            document,
            string.IsNullOrWhiteSpace(request.TransactionName) ? DefaultTransactionName : request.TransactionName!,
            DocumentTx.RejectErrors,
            edits.Select(edit => string.IsNullOrEmpty(edit.UniqueId) ? edit.ElementId.ToElementId() : document.GetElement(edit.UniqueId)?.Id)
                .OfType<ElementId>().ToList());

        var written = ApplyGroups(document, groups, dryRun: false, evidence, request.Atomic, request.ExpectedDocumentKey);
        var commitFailures = new List<(bool IsError, string Message)>();
        if (written.Any(group => group.Any(result => result.Ok)) && Commit(transaction, commitFailures, warnings) is { } reason)
            written = NotKept(written, reason);

        var results = WithKept(document, Flatten(written)).ToList();
        var applied = results.Count(result => result.Ok);
        foreach (var (_, message) in commitFailures)
            results.Add(new ParameterValueEditResult(edits.Count + results.Count, false, message, Code: EditRefusalCode.RevitRejected));

        return new ParameterValueApplyData(applied, false, results, DocumentKey: key);
    }

    internal static ParameterEditPlan.Refusal? Commit(DocumentTxScope transaction, ICollection<(bool IsError, string Message)> diagnostics, List<string>? warnings = null) {
        try {
            var kept = transaction.CommitOrThrow(diagnostics);
            warnings?.AddRange(kept.Warnings());
            return null;
        } catch (InvalidOperationException refused) when (refused.InnerException is DocumentTxNotCommittedException failure) {
            var locked = failure.Result.Failures.Any(item => item.FailureDefinitionId == BuiltInFailures.GroupFailures.AtomViolationWhenMultiPlacedInstances.Guid);
            return new(locked ? EditRefusalCode.LockedGroup : EditRefusalCode.RevitRejected, refused.Message);
        }
    }

    internal static IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> NotKept(
        IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> groups, ParameterEditPlan.Refusal reason
    ) => groups.Select(group => (IReadOnlyList<ParameterValueEditResult>)group
        .Select(result => result.Ok ? result with { Ok = false, Error = reason.Message, Code = reason.Code } : result).ToList()).ToList();

    internal static IReadOnlyList<ParameterValueEditResult> WithKept(Document document, IReadOnlyList<ParameterValueEditResult> results) =>
        results.Select(result => result is { Ok: true, Current: { } was } ? result with { Kept = ReadKept(document, was) } : result).ToList();

    private static ParameterTarget? ReadKept(Document document, ParameterTarget was) {
        try {
            return document.GetElement(was.UniqueId) is { } element && ExactParameter(element, was.ParameterId) is { } parameter
                ? ParameterTargets.Read(element, parameter) : null;
        } catch {
            return null;
        }
    }

    public static Parameter? FindOnUnitOrType(Element element, string name) {
        var type = element.Document.GetElement(element.GetTypeId());
        var matches = element.GetParameters(name).Concat(type?.GetParameters(name) ?? []).ToList();
        if (matches.Count > 1)
            throw new Refused(EditRefusalCode.AmbiguousParameterName,
                $"'{name}' matches {matches.Count} parameters on element {element.Id.Value()} and its type. Specify the owner and parameterId.");
        return matches.SingleOrDefault();
    }

    public static IList<Element> PlacedUnits(FamilySymbol type) {
        var collector = new FilteredElementCollector(type.Document);
        if (type.Category is { } category) collector.OfCategoryId(category.Id);
        return collector.WherePasses(new FamilyInstanceFilter(type.Document, type.Id)).ToElements();
    }

    private static IReadOnlyList<ParameterTypeReach> Reach(Document document, IReadOnlyList<ParameterValueEditResult> results) =>
        results.Select(result => result.Current?.UniqueId).OfType<string>().Distinct()
            .Select(document.GetElement).OfType<ElementType>().Select(ReachOf).ToList();

    private static ParameterTypeReach ReachOf(ElementType type) {
        var name = string.IsNullOrEmpty(type.FamilyName) ? type.Name : $"{type.FamilyName}: {type.Name}";
        if (type is not FamilySymbol symbol)
            return new ParameterTypeReach(type.UniqueId, name, null, "Pe counts placed units only for loadable family types.");
        try {
            var units = PlacedUnits(symbol);
            return new ParameterTypeReach(type.UniqueId, name, units.Select(unit => unit.UniqueId).ToList(), AffectedCount: units.Count);
        } catch (Exception ex) {
            return new ParameterTypeReach(type.UniqueId, name, null, ex.Message);
        }
    }

    internal static IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> ApplyGroups(
        Document document,
        IReadOnlyList<IReadOnlyList<ParameterValueEdit>> groups,
        bool dryRun,
        ParameterEditPlan.Evidence evidence,
        bool atomic = false,
        string? expectedKey = null
    ) {
        if (expectedKey != null && (!document.TryGetDocumentKey(out var key) || key.Id != expectedKey))
            return groups.Select(group => (IReadOnlyList<ParameterValueEditResult>)group.Select((_, index) =>
                new ParameterValueEditResult(index, false, $"Active document does not match expected document '{expectedKey}'.",
                    Code: EditRefusalCode.DocumentMismatch)).ToList()).ToList();
        var flat = groups.SelectMany((group, g) => group.Select((edit, k) => (Group: g, Slot: k, Edit: edit))).ToList();
        var resolved = flat.Select(item => Resolve(document, item.Edit, dryRun)).ToList();
        var plan = ParameterEditPlan.Build(
            flat.Select((item, i) => new ParameterEditPlan.Edit(item.Group,
                item.Edit with { Value = AliasValue(resolved[i].Result, item.Edit), Unit = null, RawInternal = false },
                resolved[i].Result.Current, resolved[i].Result.Error)).ToList(),
            evidence);
        if (plan.Writes.Count > ParameterValueApplyBounds.MaxEditsPerCall)
            throw new ArgumentException(
                $"Coalesced native write count {plan.Writes.Count} exceeds the {ParameterValueApplyBounds.MaxEditsPerCall}-write cap.");

        var answers = resolved.Select((item, i) => item.Result.Ok && plan.Refusals[i] is { } refusal
            ? item.Result with { Ok = false, Error = refusal.Message, Code = refusal.Code, CauseCode = refusal.Cause }
            : item.Result).ToArray();
        var blocked = atomic ? answers.FirstOrDefault(answer => !answer.Ok) : null;
        if (blocked != null) {
            for (var i = 0; i < answers.Length; i++)
                if (answers[i].Ok) answers[i] = GroupRefusal(answers[i], blocked);
        } else if (!dryRun) {
            foreach (var component in plan.Writes.GroupBy(write => atomic ? 0 : write.Component)) {
                using var together = atomic || component.Count() == 1 ? null : new SubTransaction(document);
                _ = together?.Start();
                ParameterValueEditResult? cause = null;
                foreach (var write in component) {
                    var item = resolved[write.Edit];
                    try {
                        if (item.Write!()) continue;
                        throw new InvalidOperationException($"Revit rejected the value for '{item.Result.Current!.ParameterName}' on element {item.Result.Current.ElementId}.");
                    } catch (Exception ex) {
                        cause = item.Result with { Ok = false, Error = ex.Message, Code = EditRefusalCode.RevitRejected };
                        foreach (var i in write.Edits) answers[i] = cause;
                        break;
                    }
                }
                if (cause == null && together != null && together.Commit() != TransactionStatus.Committed)
                    cause = new(0, false, "Revit did not keep the group's sub-transaction.", Code: EditRefusalCode.RevitRejected);
                else if (cause != null) _ = together?.RollBack();
                if (cause != null)
                    foreach (var i in component.SelectMany(write => write.Edits))
                        if (answers[i].Ok) answers[i] = GroupRefusal(answers[i], cause);
            }
        }
        var results = groups.Select(group => new ParameterValueEditResult[group.Count]).ToArray();
        for (var i = 0; i < flat.Count; i++) {
            var (group, slot, _) = flat[i];
            results[group][slot] = answers[i] with { Index = slot };
        }
        return results;
    }

    private static string? AliasValue(ParameterValueEditResult result, ParameterValueEdit edit) =>
        !edit.RawInternal && result is { Current.StorageType: RequestedParameterStorageType.Double, ParsedRaw: { Length: > 0 } raw }
            ? double.Parse(raw, CultureInfo.InvariantCulture).ToString("G15", CultureInfo.InvariantCulture)
            : result.ParsedRaw;

    private static ParameterValueEditResult GroupRefusal(ParameterValueEditResult result, ParameterValueEditResult cause) =>
        result with { Ok = false, Error = ParameterEditPlan.GroupRefused + cause.Error, Code = EditRefusalCode.AdmissionGroupRefused, CauseCode = cause.Code };

    private static IReadOnlyList<ParameterValueEditResult> Flatten(IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> groups) =>
        groups.SelectMany(group => group).Select((result, index) => result with { Index = index }).ToList();

    private sealed class Refused(EditRefusalCode code, string message) : InvalidOperationException(message) {
        public EditRefusalCode Code { get; } = code;
    }

    private sealed record Resolved(ParameterValueEditResult Result, Func<bool>? Write = null);

    private static Resolved Resolve(Document document, ParameterValueEdit edit, bool dryRun) {
        ParameterTarget? current = null;
        bool? canPutBack = null;
        Resolved Reject(string message, EditRefusalCode code = EditRefusalCode.TargetUnresolved) =>
            new(new(0, false, message, Current: current, Code: code, CanPutBack: canPutBack));
        try {
            var element = string.IsNullOrEmpty(edit.UniqueId)
                ? document.GetElement(edit.ElementId.ToElementId())
                : document.GetElement(edit.UniqueId);
            if (element == null)
                return Reject($"Element {DescribeElementReference(edit)} was not found in the active document.");
            if (edit.ElementId != 0 && element.Id.Value() != edit.ElementId)
                return Reject($"ElementId {edit.ElementId} and UniqueId '{edit.UniqueId}' point to different elements.",
                    EditRefusalCode.ElementReferenceMismatch);

            Parameter? parameter;
            if (edit.ParameterId is { } parameterId)
                parameter = ExactParameter(element, parameterId);
            else if (!dryRun)
                return Reject("A wet run addresses the parameter by exact parameterId; parameterName is dry-run discovery only.");
            else if (string.IsNullOrWhiteSpace(edit.ParameterName))
                return Reject("Edit requires parameterId, or parameterName on a dry run.");
            else
                parameter = FindOnUnitOrType(element, edit.ParameterName!);
            if (parameter == null)
                return Reject($"Parameter '{DescribeParameterReference(edit)}' was not found on element {DescribeElementReference(edit)}{(edit.ParameterId == null ? " or its type" : "")}.");

            var owner = parameter.Element;
            current = ParameterTargets.Read(owner, parameter, edit.Expected?.ParameterName ?? edit.ParameterName);
            if (edit.Expected?.DocumentKey is { } key && current.DocumentKey != key)
                return Reject($"Target belongs to another document '{key}'.", EditRefusalCode.DocumentMismatch);
            if (current.ReadOnlyReason is { } reason)
                return Reject(reason, ParameterTargets.Locked(owner, parameter) ? EditRefusalCode.LockedGroup : EditRefusalCode.ReadOnly);
            canPutBack = parameter.HasValue || parameter.StorageType == StorageType.String || CanClear(document, parameter);
            var (raw, display, write) = ParseValue(document, parameter, edit);
            return new(new(0, true, ParsedRaw: raw, ParsedDisplay: display, Current: current, CanPutBack: canPutBack), write);
        } catch (Refused ex) {
            return Reject(ex.Message, ex.Code);
        } catch (Exception ex) {
            return Reject(ex.Message, current == null ? EditRefusalCode.TargetUnresolved : EditRefusalCode.InvalidValue);
        }
    }

    private static bool CanClear(Document document, Parameter parameter) =>
        parameter.IsShared && document.GetElement(parameter.Id) is SharedParameterElement shared && shared.ShouldHideWhenNoValue();

    private static Parameter? ExactParameter(Element element, long parameterId) {
        if (parameterId < 0) {
            try {
                return element.get_Parameter((BuiltInParameter)parameterId);
            } catch {
                return null;
            }
        }
        return element.Parameters.Cast<Parameter>().FirstOrDefault(parameter => parameter.Id.Value() == parameterId);
    }

    private static (string ParsedRaw, string? ParsedDisplay, Func<bool> Write) ParseValue(
        Document document,
        Parameter parameter,
        ParameterValueEdit edit
    ) {
        var value = edit.Value;
        if (parameter.StorageType != StorageType.Double && !string.IsNullOrWhiteSpace(edit.Unit))
            throw new Refused(EditRefusalCode.InvalidUnit,
                $"Unit '{edit.Unit}' was supplied but parameter '{parameter.Definition?.Name}' has {parameter.StorageType} storage; units apply to Double parameters only.");

        if (edit.Clear) {
            if (value != null)
                throw new InvalidOperationException("Clear and value are mutually exclusive; pass one.");
            return CanClear(document, parameter)
                ? ("", null, () => !parameter.HasValue || parameter.ClearValue())
                : throw new Refused(EditRefusalCode.CannotClear,
                    $"Parameter '{parameter.Definition?.Name}' cannot be made blank. Revit clears only a shared parameter that is hidden when it has no value.");
        }

        if (parameter.StorageType == StorageType.String) {
            var stringValue = value ?? string.Empty;
            return (stringValue, null, () => parameter.Set(stringValue));
        }

        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException(
                $"A value is required for {parameter.StorageType} parameter '{parameter.Definition?.Name}'.");

        switch (parameter.StorageType) {
            case StorageType.Integer: {
                var intValue = ParseInteger(parameter, value!);
                return (intValue.ToString(CultureInfo.InvariantCulture), null, () => parameter.Set(intValue));
            }
            case StorageType.Double: {
                var doubleValue = ParseDouble(document, parameter, edit, value!);
                if (double.IsNaN(doubleValue) || double.IsInfinity(doubleValue))
                    throw new InvalidOperationException("A finite number is required.");
                return (
                    doubleValue.ToString("G17", CultureInfo.InvariantCulture),
                    FormatDisplayEcho(document, parameter, doubleValue),
                    () => parameter.Set(doubleValue));
            }
            case StorageType.ElementId: {
                var elementIdValue = long.Parse(value, CultureInfo.InvariantCulture);
                return (elementIdValue.ToString(CultureInfo.InvariantCulture), null,
                    () => parameter.Set(elementIdValue.ToElementId()));
            }
            default:
                throw new InvalidOperationException(
                    $"Unsupported storage type {parameter.StorageType} for parameter '{parameter.Definition?.Name}'.");
        }
    }

    private static int ParseInteger(Parameter parameter, string value) {
        if (parameter.Definition?.GetDataType() is { } dataType && dataType == SpecTypeId.Boolean.YesNo)
            return YesNoValue.TryParse(value, out var yes) ? (yes ? 1 : 0) : throw new InvalidOperationException(
                $"Value '{value}' is not a Yes/No value for parameter '{parameter.Definition.Name}' (yes/no/true/false in any case, or 1/0).");
        if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var intValue))
            return intValue;
        throw new InvalidOperationException($"Value '{value}' is not a valid integer for parameter '{parameter.Definition?.Name}'.");
    }

    private static double ParseDouble(Document document, Parameter parameter, ParameterValueEdit edit, string value) {
        var dataType = parameter.Definition?.GetDataType();
        var isMeasurable = IsMeasurableSpec(dataType);

        if (!string.IsNullOrWhiteSpace(edit.Unit)) {
            if (edit.RawInternal)
                throw new Refused(EditRefusalCode.InvalidUnit, "Unit and rawInternal are mutually exclusive; pass one.");
            if (!isMeasurable)
                throw new Refused(EditRefusalCode.InvalidUnit,
                    $"Unit '{edit.Unit}' was supplied but parameter '{parameter.Definition?.Name}' has no measurable spec; omit unit.");
            try { return UnitValueResolver.ToInternal(value, edit.Unit!, dataType!); }
            catch (InvalidOperationException) {
                try { _ = ParameterUnitResolver.Resolve(edit.Unit!, dataType!); }
                catch (InvalidOperationException ex) { throw new Refused(EditRefusalCode.InvalidUnit, ex.Message); }
                throw;
            }
        }

        if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var bare)) {
            if (edit.RawInternal || !isMeasurable || !ParameterUnitResolver.HasUnit(dataType!) ||
                dataType == SpecTypeId.Number && document.GetUnits().GetFormatOptions(dataType).GetUnitTypeId() == UnitTypeId.General)
                return bare;

            throw new Refused(EditRefusalCode.AmbiguousBareNumber,
                $"Bare numeric value '{value}' is ambiguous for measurable parameter '{parameter.Definition?.Name}'. Pass unit (e.g. unit: \"CFM\"), or rawInternal: true if the value is already in internal units.");
        }

        if (dataType != null &&
            UnitValueResolver.TryParse(document.GetUnits(), dataType, value, out var parsed))
            return parsed;

        throw new InvalidOperationException(
            $"Value '{value}' is not a parseable unit display string for parameter '{parameter.Definition?.Name}'. Prefer value + unit for exact conversion.");
    }

    private static bool IsMeasurableSpec(ForgeTypeId? dataType) {
        if (dataType == null || dataType.Empty())
            return false;

        try {
            return UnitUtils.IsMeasurableSpec(dataType);
        } catch {
            return false;
        }
    }

    private static string? FormatDisplayEcho(Document document, Parameter parameter, double internalValue) {
        var dataType = parameter.Definition?.GetDataType();
        if (!IsMeasurableSpec(dataType))
            return null;

        try {
            return UnitFormatUtils.Format(document.GetUnits(), dataType!, internalValue, forEditing: false);
        } catch {
            return null;
        }
    }

    private static string DescribeElementReference(ParameterValueEdit edit) =>
        string.IsNullOrEmpty(edit.UniqueId) ? edit.ElementId.ToString(CultureInfo.InvariantCulture) : edit.UniqueId!;

    private static string DescribeParameterReference(ParameterValueEdit edit) =>
        edit.ParameterId?.ToString(CultureInfo.InvariantCulture) ?? edit.ParameterName ?? "<unspecified>";
}
