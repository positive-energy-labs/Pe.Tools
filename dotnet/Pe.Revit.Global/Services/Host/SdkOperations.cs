using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Revit.Loader;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Transport;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.HostContracts.Scripting;
using Serilog;
using System.Threading;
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

    // The SDK's synchronous callback holds the Revit API turn. Bind handlers that complete in that
    // turn until the SDK can await a handler outside the queue and carry its Product call context.
    private static readonly string[] ReadOnlyKeys = [
        "host.ops.catalog",
        "revit.context.document-session",
        "revit.context.summary",
        "family.look",
        "family.loadTest"
    ];

    /// <summary>
    ///     Binds the read-only ops and <c>scripting.execute</c>. The returned handle owns the scripting
    ///     handler's external event; dispose it at payload shutdown (the SDK disposes the catalog).
    /// </summary>
    public static IDisposable Bind(PeOperationCatalog catalog) {
        Pe.Revit.SettingsRuntime.Json.ValueDomains.SettingsValueDomainBootstrap.RegisterDefaults();
        OperationMonitor.Attach(RevitUiSession.CurrentUIApplication.Application);
        _ = OpRegistry.RegisterFromLoadedPeAssemblies();
        _ = OpRegistry.Bind(new RevitDataRequestService());
        foreach (var key in ReadOnlyKeys) {
            if (!OpRegistry.TryGet(key, out var op))
                throw new InvalidOperationException($"Product op '{key}' is not registered.");
            catalog.BindWithEvidence(key, (document, body, ct) =>
                ProductOpDispatcher.RunSdk(op, body, document as DbDocument, ct));
        }

        // scripting.execute's op method waits for an external event, which cannot fire while the SDK
        // queue holds the API thread; the SDK body runs the script in place instead. The SDK token
        // links into the script's `ct`, so a script that checks it yields to `op cancel`.
        var scripting = new ScriptingBridgeMessageHandler(
            () => RevitUiSession.CurrentUIApplication,
            message => Log.Information("Revit scripting notification: {Message}", message)
        );
        _ = OpRegistry.Bind(scripting);
        if (!OpRegistry.TryGet("scripting.execute", out var scriptOp))
            throw new InvalidOperationException("Product op 'scripting.execute' is not registered.");
        catalog.BindWithEvidence(scriptOp.Key, (document, body, ct) =>
            ProductOpDispatcher.RunSdk(scriptOp, body, document as DbDocument, ct, (payload, wrapped, scope) => {
                var result = scripting.ExecuteOnApiThread(
                    JsonConvert.DeserializeObject<ExecuteRevitScriptRequest>(payload, Json)
                    ?? throw BridgeOperationExceptions.BadRequest("scripting.execute needs a request body."),
                    (RevitDocument)wrapped!, ct, scope);
                // The script service reports a yield as a Cancelled result.
                if (result.Status == ScriptExecutionStatus.Cancelled)
                    ct.ThrowIfCancellationRequested();
                return result;
            }));
        Log.Information("SDK op catalog bound {Count} product operations.", ReadOnlyKeys.Length + 1);
        return scripting;
    }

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
