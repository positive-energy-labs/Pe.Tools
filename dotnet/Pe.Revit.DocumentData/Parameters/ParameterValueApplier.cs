using Pe.Revit.Parameters;
using Pe.Shared.RevitData.Families;
using Pe.Revit.Failures;
using Pe.Revit.Tasks;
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
        if (edits.Count == 0)
            return new ParameterValueApplyData(0, request.DryRun, []);

        var groups = edits.Select(edit => (IReadOnlyList<ParameterValueEdit>)[edit]).ToList();
        if (request.DryRun)
            return new ParameterValueApplyData(0, true, Flatten(ApplyGroups(document, groups, dryRun: true, evidence)));

        using var transaction = DocumentSandbox.BeginCommit(
            document,
            string.IsNullOrWhiteSpace(request.TransactionName) ? DefaultTransactionName : request.TransactionName!,
            DocumentTx.RejectErrors,
            edits.Select(edit => string.IsNullOrEmpty(edit.UniqueId) ? edit.ElementId.ToElementId() : document.GetElement(edit.UniqueId)?.Id)
                .OfType<ElementId>());

        var written = ApplyGroups(document, groups, dryRun: false, evidence);
        var commitFailures = new List<(bool IsError, string Message)>();
        if (written.Any(group => group.Any(result => result.Ok)) && Commit(transaction, commitFailures, warnings) is { } reason)
            written = NotKept(written, reason);

        var results = Flatten(written).ToList();
        var applied = results.Count(result => result.Ok);
        foreach (var (_, message) in commitFailures)
            results.Add(new ParameterValueEditResult(edits.Count + results.Count, false, message));

        return new ParameterValueApplyData(applied, false, results);
    }

    internal static string? Commit(DocumentTx transaction, ICollection<(bool IsError, string Message)> diagnostics, List<string>? warnings = null) {
        try {
            var kept = transaction.CommitOrThrow(diagnostics);
            warnings?.AddRange(kept.Warnings());
            return null;
        } catch (InvalidOperationException refused) when (refused.InnerException is TxNotCommittedException) {
            return refused.Message;
        }
    }

    internal static IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> NotKept(
        IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> groups, string reason
    ) => groups.Select(group => (IReadOnlyList<ParameterValueEditResult>)group
        .Select(result => result.Ok ? result with { Ok = false, Error = reason } : result).ToList()).ToList();

    internal static IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> ApplyGroups(
        Document document,
        IReadOnlyList<IReadOnlyList<ParameterValueEdit>> groups,
        bool dryRun,
        ParameterEditPlan.Evidence evidence
    ) {
        var flat = groups.SelectMany((group, g) => group.Select((edit, k) => (Group: g, Slot: k, Edit: edit))).ToList();
        var resolved = flat.Select(item => Resolve(document, item.Edit, dryRun)).ToList();
        var plan = ParameterEditPlan.Build(
            flat.Select((item, i) => new ParameterEditPlan.Edit(item.Group, item.Edit, resolved[i].Current, resolved[i].Refusal)).ToList(),
            evidence);
        if (plan.Writes.Count > ParameterValueApplyBounds.MaxEditsPerCall)
            throw new ArgumentException(
                $"Coalesced native write count {plan.Writes.Count} exceeds the {ParameterValueApplyBounds.MaxEditsPerCall}-write cap.");

        var answers = new ParameterValueEditResult?[flat.Count];
        foreach (var component in plan.Writes.GroupBy(write => write.Component).Select(writes => writes.ToList())) {
            using var together = dryRun || component.Count == 1 ? null : new SubTransaction(document);
            _ = together?.Start();
            var done = component.Select(write => Write(document, resolved[write.Edit].Parameter!, flat[write.Edit].Edit, dryRun)).ToList();
            var cause = done.FirstOrDefault(result => !result.Ok)?.Error;
            if (cause is null && together is not null && together.Commit() != TransactionStatus.Committed)
                cause = "Revit did not keep the group's sub-transaction.";
            else if (cause is not null) _ = together?.RollBack();
            for (var k = 0; k < component.Count; k++)
                foreach (var i in component[k].Edits)
                    answers[i] = cause is null || !done[k].Ok ? done[k]
                        : done[k] with { Ok = false, Error = ParameterEditPlan.GroupRefused + cause, Code = EditRefusalCode.AdmissionGroupRefused };
        }
        var results = groups.Select(group => new ParameterValueEditResult[group.Count]).ToArray();
        for (var i = 0; i < flat.Count; i++) {
            var (group, slot, _) = flat[i];
            var answer = answers[i] ?? new ParameterValueEditResult(slot, false, plan.Refusals[i]?.Message,
                Code: plan.Refusals[i]?.Code, CauseCode: plan.Refusals[i]?.Cause);
            results[group][slot] = answer with { Index = slot, Current = resolved[i].Current };
        }
        return results;
    }

    private static IReadOnlyList<ParameterValueEditResult> Flatten(IReadOnlyList<IReadOnlyList<ParameterValueEditResult>> groups) =>
        groups.SelectMany(group => group).Select((result, index) => result with { Index = index }).ToList();

    private static (Parameter? Parameter, ParameterTarget? Current, string? Refusal) Resolve(
        Document document, ParameterValueEdit edit, bool dryRun
    ) {
        try {
            var element = string.IsNullOrEmpty(edit.UniqueId)
                ? document.GetElement(edit.ElementId.ToElementId())
                : document.GetElement(edit.UniqueId);
            if (element == null)
                return (null, null, $"Element {(string.IsNullOrEmpty(edit.UniqueId) ? edit.ElementId : edit.UniqueId)} was not found in the active document.");

            Parameter? parameter;
            if (edit.ParameterId is { } parameterId)
                parameter = ExactParameter(element, parameterId);
            else if (!dryRun)
                return (null, null, "A wet run addresses the parameter by exact parameterId; parameterName is dry-run discovery only.");
            else if (string.IsNullOrWhiteSpace(edit.ParameterName))
                return (null, null, "Edit requires parameterId, or parameterName on a dry run.");
            else
                parameter = element.LookupParameter(edit.ParameterName);

            return parameter == null
                ? (null, null, $"Parameter '{DescribeParameterReference(edit)}' was not found on element {edit.ElementId}.")
                : (parameter, ParameterTargets.Read(element, parameter, edit.Expected?.ParameterName ?? edit.ParameterName), null);
        } catch (Exception ex) {
            return (null, null, ex.Message);
        }
    }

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

    private static ParameterValueEditResult Write(Document document, Parameter parameter, ParameterValueEdit edit, bool dryRun) {
        try {
            if (parameter.IsReadOnly)
                return new ParameterValueEditResult(0, false,
                    $"Parameter '{parameter.Definition?.Name ?? DescribeParameterReference(edit)}' is read-only on element {edit.ElementId}.");

            var (parsedRaw, parsedDisplay, write) = ParseValue(document, parameter, edit);
            if (!dryRun && !write())
                return new ParameterValueEditResult(0, false,
                    $"Revit rejected value '{edit.Value}' for parameter '{parameter.Definition?.Name}' on element {edit.ElementId}.",
                    parsedRaw, parsedDisplay);

            return new ParameterValueEditResult(0, true, null, parsedRaw, parsedDisplay);
        } catch (Exception ex) {
            return new ParameterValueEditResult(0, false, ex.Message);
        }
    }

    private static (string ParsedRaw, string? ParsedDisplay, Func<bool> Write) ParseValue(
        Document document,
        Parameter parameter,
        ParameterValueEdit edit
    ) {
        var value = edit.Value;
        if (parameter.StorageType != StorageType.Double && !string.IsNullOrWhiteSpace(edit.Unit))
            throw new InvalidOperationException(
                $"Unit '{edit.Unit}' was supplied but parameter '{parameter.Definition?.Name}' has {parameter.StorageType} storage; units apply to Double parameters only.");

        if (parameter.StorageType == StorageType.String) {
            var stringValue = value ?? string.Empty;
            return (stringValue, null, () => parameter.Set(stringValue));
        }

        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException(
                $"A value is required for {parameter.StorageType} parameter '{parameter.Definition?.Name}'.");

        switch (parameter.StorageType) {
            case StorageType.Integer: {
                var intValue = ParseInteger(parameter, value);
                return (intValue.ToString(CultureInfo.InvariantCulture), null, () => parameter.Set(intValue));
            }
            case StorageType.Double: {
                var doubleValue = ParseDouble(document, parameter, edit, value);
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
                throw new InvalidOperationException("Unit and rawInternal are mutually exclusive; pass one.");
            if (!isMeasurable)
                throw new InvalidOperationException(
                    $"Unit '{edit.Unit}' was supplied but parameter '{parameter.Definition?.Name}' has no measurable spec; omit unit.");
            return UnitValueResolver.ToInternal(value, edit.Unit!, dataType!);
        }

        if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var bare)) {
            if (edit.RawInternal || !isMeasurable || !ParameterUnitResolver.HasUnit(dataType!))
                return bare;

            throw new InvalidOperationException(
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

    private static string DescribeParameterReference(ParameterValueEdit edit) =>
        edit.ParameterId?.ToString(CultureInfo.InvariantCulture) ?? edit.ParameterName ?? "<unspecified>";
}
