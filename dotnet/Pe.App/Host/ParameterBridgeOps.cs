using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Operations;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.App.Host;

/// <summary>
///     The direct parameter write edge, for parameters no schedule shows. Same safety as `schedule.cells.apply`: every
///     wet edit carries the evidence it was reviewed against, the domain compares it to a fresh read inside its
///     transaction, and conflicting aliases refuse. A refused edit is an answer, never a reason to retry by name.
/// </summary>
internal static class ParameterBridgeOps {
    [Op("revit.apply.parameter-values", OpSubject.Elements, OpTouches.Metadata, Internal = true,
        Does = "Write element parameter values in one transaction, including parameters no schedule shows. First call revit.detail.parameter-values with parameterId or parameterName. For each edit, use the returned current.parameterId and copy current into expected. Missing or stale evidence refuses the edit. Identical edits to one parameter write once. Conflicting edits to one parameter are refused together.",
        Title = "Apply Parameter Values", Finds = ["parameters", "apply", "mutation", "elements", "unscheduled", "evidence", "expected", "write"],
        Actor = OpActor.Any, Cost = OpCost.Mutation,
        Example = """{ "edits": [{ "elementId": 12345, "parameterId": -1001203, "value": "AHU-2", "expected": { "elementId": 12345, "parameterId": -1001203, "parameterName": "Mark", "storageType": "String", "isReadOnly": false, "hasValue": true, "rawValue": "AHU-1" } }] }""")]
    private static ParameterValueApplyData Apply(ParameterValueApplyRequest request, RevitDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        // The mode is the entry (ADR 0028): the evidence read is revit.detail.parameter-values.
        if (request.DryRun)
            throw BridgeOperationExceptions.BadRequest("This entry writes. Read evidence through revit.detail.parameter-values.",
                [BridgeOperationExceptions.Issue("$.dryRun", Pe.Revit.Loader.BridgeWire.Codes.BadBody, "Omit dryRun when applying values.", null)]);
        var target = document.Value;
        if (target.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The document is read-only. Open a writable document, or plan to read evidence.");
        EngineEdge.RequireReachableCentral(target);
        try { return ParameterValueApplier.Apply(target, request); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    [Op("revit.detail.parameter-values", OpSubject.Elements, OpTouches.Metadata, Internal = true, Does = "Read the evidence revit.apply.parameter-values needs, without a transaction: resolve each edit (element by UniqueId or ElementId; parameterId exactly, or parameterName), parse its value in the parameter's units, and return Current per edit (element, parameter id, storage, read-only, hasValue, raw value) and the parsed raw and display values. Send Current back as each wet edit's expected.", Title = "Plan Parameter Values", Finds = ["parameters", "plan", "evidence", "elements", "dry run"], Actor = OpActor.Any, Cost = OpCost.Bounded, Example = "{ \"edits\": [{ \"elementId\": 0, \"uniqueId\": \"<UniqueId>\", \"parameterName\": \"Diameter\", \"value\": \"25\", \"unit\": \"Millimeters\" }] }")]
    private static ParameterValueApplyData Plan(ParameterValueApplyRequest request, RevitDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        try { return ParameterValueApplier.Apply(document.Value, request with { DryRun = true }); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }
}
