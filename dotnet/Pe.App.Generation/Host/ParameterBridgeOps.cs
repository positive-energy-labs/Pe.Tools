using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Operations;
using PeSdk.Public.Wire;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData;

namespace Pe.App.Host;

internal static class ParameterBridgeOps {
    internal static ParameterValueApplyData Apply(ParameterValueApplyRequest request, RevitDocument document, ModelWrite scope, CancellationToken cancellationToken) {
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

    internal static ParameterValueApplyData Plan(ParameterValueApplyRequest request, RevitDocument document, CancellationToken cancellationToken) {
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
