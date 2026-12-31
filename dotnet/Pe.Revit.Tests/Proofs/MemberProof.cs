using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Revit.Operations;
using Pe.Revit.Scripting.Run;
using Pe.Revit.Scripting.Transport;
using Pe.Revit.Tests.Proofs;
using Pe.Shared.HostContracts.Bridge;
using Pe.Shared.HostContracts.Run;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Serialization;
using PeSdk.Public.Operations;
using PeSdk.Public.Wire;

namespace Pe.Revit.Tests;

internal sealed record MemberProof(object? Response, Touched Touched, PeOperationOutcome Reply) {
    public PeError? Error => this.Reply.Error;

    public static MemberProof Run(UIApplication ui, Document document, Delegate method, object request,
        string? via = null, CancellationToken cancellation = default, string[]? writes = null,
        bool allowIrreversible = false, bool preview = false) {
        using var scoped = new ScopedTestTracker(ui);
        using var queue = new InlineRevitTaskQueue(ui);
        var members = new CsMemberRegistry();
        var binding = members.Add(method, requiresVia: via is not null, writes: writes).Descriptor;
        var dispatcher = new PeRunDispatcher(new ScriptingBridgeMessageHandler(() => ui).ExecutionService, members, queue, scoped.Tracker);
        var effectiveAllowIrreversible = allowIrreversible || request is ExecuteRevitScriptRequest { AllowIrreversible: true, Rollback: false };
        var mode = preview ? "preview" : binding.ScopeType == typeof(TransactRead) && !effectiveAllowIrreversible ? "read" : "commit";
        var input = new { member = binding.MemberId, mode, allowIrreversible = effectiveAllowIrreversible, input = request };
        var tracked = scoped.Tracker.TryGet(document)!;
        var context = new PeBasicOperationContext(Guid.NewGuid().ToString("D"), RunWireLimits.OperationKey,
            JsonConvert.SerializeObject(input, RevitDataJson.Wire), tracked.Fence, cancellation, JsonConvert.SerializeObject(new { via }));
        var reply = dispatcher.ExecuteAsync(context).GetAwaiter().GetResult();
        var result = JObject.Parse(reply.ResultJson!)["result"]?.ToString(Formatting.None);
        var touched = JObject.Parse(reply.MetadataJson ?? "{}")["touched"];
        var serializer = JsonSerializer.Create(RevitDataJson.Wire);
        return new(result is null ? null : JsonConvert.DeserializeObject(result, binding.ReturnType, RevitDataJson.Wire),
            touched?.ToObject<Touched>(serializer) ?? new Touched.None(), new(reply.Verdict, reply.EffectKnowledge, result, reply.Error, reply.MetadataJson));
    }
}
