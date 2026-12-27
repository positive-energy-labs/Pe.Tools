using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Operations;
using Pe.Revit.Public.Wire;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.App.Host;

internal static class ParameterBridgeOps {
    [Op("revit.apply.parameter-values", OpSubject.Elements, OpTouches.Metadata, Internal = true,
        Does = "Write element parameter values in one transaction, including parameters no schedule shows. First call revit.detail.parameter-values with parameterId or parameterName. For each edit, use the returned current.elementId, current.uniqueId and current.parameterId, which name the type when the parameter is on the type, and copy current into expected. Missing or stale evidence refuses the edit. Identical edits to one parameter write once. Conflicting edits to one parameter are refused together. In each result, current is the value before the write and kept is what Revit holds after it; they can differ from what you sent. A written result without kept could not be read back. To make a value blank, send clear: true without a value.",
        Title = "Apply Parameter Values", Finds = ["parameters", "apply", "mutation", "elements", "unscheduled", "evidence", "expected", "write"],
        Cost = OpCost.Mutation,
        Example = """{ "edits": [{ "elementId": 12345, "parameterId": -1001203, "value": "AHU-2", "expected": { "elementId": 12345, "uniqueId": "<UniqueId>", "parameterId": -1001203, "parameterName": "Mark", "storageType": "String", "isReadOnly": false, "hasValue": true, "rawValue": "AHU-1" } }] }""")]
    private static ParameterValueApplyData Apply(ParameterValueApplyRequest request, RevitDocument document, ModelWrite scope, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        if (request.DryRun)
            throw BridgeOperationExceptions.BadRequest("This entry writes. Read evidence through revit.detail.parameter-values.",
                [BridgeOperationExceptions.Issue("$.dryRun", PeErrorCodes.InvalidRequest, "Omit dryRun when applying values.", null)]);
        var target = document.Value;
        if (target.IsReadOnly)
            throw BridgeOperationExceptions.Conflict("The document is read-only. Open a writable document, or plan to read evidence.");
        EngineEdge.RequireReachableCentral(target);
        try { return Run(document, request); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    [Op("revit.detail.parameter-values", OpSubject.Elements, OpTouches.Metadata, Internal = true, Does = "Read the evidence revit.apply.parameter-values needs, without a transaction: resolve each edit (element by UniqueId or ElementId; parameterId exactly on that element, or parameterName on the element and then on its type), parse its value in the parameter's units, and return Current per edit (element, parameter id, storage, read-only, hasValue, raw value) and the parsed raw and display values. Current is the value now; nothing is written, so there is no kept. canPutBack false means the value is blank now and could not be made blank again after a write. Types lists each type an edit would change with the placed units it reaches, or why they could not be counted. Send Current back as each wet edit's expected, and write to the element Current names.", Title = "Plan Parameter Values", Finds = ["parameters", "plan", "evidence", "elements", "dry run"], Cost = OpCost.Bounded, Example = "{ \"edits\": [{ \"elementId\": 0, \"uniqueId\": \"<UniqueId>\", \"parameterName\": \"Diameter\", \"value\": \"25\", \"unit\": \"Millimeters\" }] }")]
    private static ParameterValueApplyData Plan(ParameterValueApplyRequest request, RevitDocument document, CancellationToken cancellationToken) {
        cancellationToken.ThrowIfCancellationRequested();
        try { return Run(document, request with { DryRun = true }); }
        catch (ArgumentException exception) { throw BridgeOperationExceptions.BadRequest(exception.Message); }
    }

    private static ParameterValueApplyData Run(RevitDocument document, ParameterValueApplyRequest request) {
        var target = document.Value;
        if (!target.TryGetDocumentKey(out var key))
            throw BridgeOperationExceptions.Conflict("The active document has no stable key. Reopen it before editing parameters.");
        return ParameterValueApplier.Apply(target, request with { ExpectedDocumentKey = request.ExpectedDocumentKey ?? key.Id });
    }
}
