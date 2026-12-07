using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Revit.Loader;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.Tasks;
using Pe.Shared.HostContracts.Operations;
using Serilog;
using DbDocument = Autodesk.Revit.DB.Document;

namespace Pe.Revit.Global.Services.Host;

/// <summary>
///     Binds product ops into the SDK op catalog (ADR 0009 law 11) so <c>pe-revit op run &lt;key&gt;</c>
///     runs them on the SDK queue under the SDK receipt, even when Pe.Host is down.
/// </summary>
public static class SdkOperations {
    internal static readonly JsonSerializerSettings Json = new() {
        NullValueHandling = NullValueHandling.Ignore,
        // The catalog declares every DateTime as JSON Schema date-time, which requires an offset.
        // The default (RoundtripKind) writes an Unspecified-kind value, such as default(DateTime), with
        // none, and every client's decoder then refuses the whole answer. Unspecified is read as UTC.
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
        ContractResolver = new DefaultContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    /// <summary>
    ///     Binds every product operation into the SDK catalog under one shared
    ///     <see cref="RequestService" />, <see cref="ThrottleGate" />, and scripting handler.
    ///     The payload owns the returned scripting handler's lifetime.
    /// </summary>
    public static IDisposable Bind(PeOperationCatalog catalog, RevitTaskQueue queue) {
        var modules = HostRuntime.RequireModuleRegistry();
        Pe.Revit.SettingsRuntime.Json.ValueDomains.SettingsValueDomainBootstrap.RegisterDefaults();
        OperationMonitor.Attach(RevitUiSession.CurrentUIApplication.Application);
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        var scripting = new ScriptingBridgeMessageHandler(
            () => RevitUiSession.CurrentUIApplication,
            message => Log.Information("Revit scripting notification: {Message}", message)
        );
        try {
            _ = OpRegistry.Bind(new RequestService(queue, modules, new ThrottleGate()), new RevitDataRequestService(), scripting);
            var operations = OpRegistry.All.Where(op => op.Key != "op.cancel").ToArray();
            foreach (var op in operations)
                catalog.BindAsyncWithEvidence(op.Key, (uiApp, requestId, body, target, via, lateSettle, ct) =>
                    ProductOpDispatcher.RunSdkAsync(op, uiApp, requestId, body, target, via, lateSettle, ct, queue, scripting));
            Log.Information("SDK op catalog bound {Count} product operations.", operations.Length);
            return scripting;
        } catch {
            scripting.Dispose();
            throw;
        }
    }

    // Public Host catalog declaration for cancellation; Pe.Host routes op.cancel to SDK POST /op/{id}/cancel.
    [Op("op.cancel", OpSubject.None, OpTouches.Metadata,
        Does = "Signal cooperative cancellation to one in-flight bridge request, named by the requestId it was sent under. The operation stops at its next checkpoint and answers with a cancelled outcome; work already committed inside Revit is not undone, and an operation that never checks its token cannot be interrupted.",
        Title = "Cancel Bridge Request",
        Actor = OpActor.Any,
        Finds = ["cancel", "stop", "abort", "request", "timeout"],
        Tier = OpTier.Expert)]
    private static Task<OpCancelData> CancelAsync(OpCancelRequest request, SessionWrite scope, CancellationToken cancellationToken) =>
        throw new NotSupportedException("op.cancel is routed by Pe.Host to the SDK /op/{id}/cancel endpoint.");

    /// <summary>The wrapper an op's <see cref="OpNeeds" /> asks for, refused when the document cannot serve it.</summary>
    internal static object? Wrap(OpNeeds needs, DbDocument? document) {
        if (needs == OpNeeds.Nothing)
            return null;
        OpDocumentGate.Require(needs, document != null, document?.IsFamilyDocument == true);
        return needs switch {
            OpNeeds.Document => new RevitDocument(document!),
            OpNeeds.ProjectDocument => new ProjectDocument(document!),
            OpNeeds.FamilyDocument => new FamilyDocument(document!),
            _ => null
        };
    }
}
