using Pe.Revit.Failures;
using Pe.Revit.FamilyFoundry.Verify;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.RevitData.Families;
using FamilyDocument = Pe.Revit.Operations.FamilyDocument;
using TransactRead = Pe.Revit.Operations.TransactRead;

namespace Pe.App.Host;

internal static class FamilyVerifyBridgeOps {
    internal static FamilyLookData Look(FamilyLookRequest request, FamilyDocument document, TransactRead scope) =>
        WithoutDialogs(() => scope.Run("family.look", () => document.Value.LookFamily(request)));

    internal static FamilyLoadTestData LoadTest(FamilyLoadTestRequest request, FamilyDocument document, TransactRead scope) =>
        WithoutDialogs(() => document.Value.LoadTestFamily(request, scope));

    private static T WithoutDialogs<T>(Func<T> run) {
        var dialogs = new List<(bool IsError, string Message)>();
        try {
            var result = RevitDialogs.NoModal(dialogs, run);
            if (dialogs.Count != 0)
                throw BridgeOperationExceptions.Conflict("Family verification encountered a dialog.",
                    dialogs.Select(d => BridgeOperationExceptions.Issue("$", "DialogRefused", d.Message, null)).ToList());
            return result;
        } catch (Exception exception) when (dialogs.Count != 0) {
            throw BridgeOperationExceptions.Conflict(exception.Message + Environment.NewLine + string.Join(Environment.NewLine, dialogs.Select(d => d.Message)),
                dialogs.Select(d => BridgeOperationExceptions.Issue("$", "DialogRefused", d.Message, null)).ToList());
        }
    }
}
