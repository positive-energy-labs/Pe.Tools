using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using Pe.Shared.HostContracts.Operations;
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.ExceptionServices;

namespace Pe.Shared.HostContracts.Run;

public enum CsMemberDocumentKind { None, Document, ProjectDocument, FamilyDocument }

public sealed record CsMemberDescriptor(
    string MemberId, CsMemberDocumentKind DocumentKind, bool PureRead, bool RequiresRevitThread,
    bool RequiresFence, Type? InputType, Type ReturnType, string? ExperimentalDiagnosticId = null,
    Type? ScopeType = null, bool RequiresVia = false, IReadOnlyList<string>? Writes = null);

public sealed record MemberList(int HostContractVersion, IReadOnlyCollection<string> Keys);


public interface ICsDocumentBinder {
    object? BindDocument(CsMemberDocumentKind kind, Type parameterType, object? rawDocument);
}

public static class CsMemberDocumentGate {
    public static void Require(CsMemberDocumentKind kind, bool hasDocument, bool isFamilyDocument) {
        var expected = kind switch {
            CsMemberDocumentKind.Document => "Revit document",
            CsMemberDocumentKind.ProjectDocument => "project document",
            CsMemberDocumentKind.FamilyDocument => "family document",
            _ => null
        };
        if (expected is null) return;
        if (hasDocument && (kind == CsMemberDocumentKind.Document || (kind == CsMemberDocumentKind.ProjectDocument && !isFamilyDocument) || (kind == CsMemberDocumentKind.FamilyDocument && isFamilyDocument)))
            return;
        var actual = !hasDocument ? "no document" : isFamilyDocument ? "family document" : "project document";
        var message = $"Member requires a {expected}, but the target document is {actual}.";
        throw BridgeOperationExceptions.BadRequest(message, [BridgeOperationExceptions.Issue("$", "INVALID_DOCUMENT", message, $"Open a {expected} and retry.")]);
    }
}

public sealed class CsMemberBinding(CsMemberDescriptor descriptor, MethodInfo method, object? target, ParameterInfo? inputParam, ParameterInfo? docParam, bool hasCt) {
    public CsMemberDescriptor Descriptor { get; } = descriptor;

    internal async Task<object?> InvokeAsync(JToken? input, object? rawDocument, ICsDocumentBinder binder, JsonSerializerSettings json, CancellationToken ct, object? scope) {
        if (!method.IsStatic && target is null)
            throw new InvalidOperationException($"Member '{this.Descriptor.MemberId}' has no bound target instance.");
        var parameters = method.GetParameters();
        var args = new object?[parameters.Length];
        for (var i = 0; i < parameters.Length; i++) {
            var p = parameters[i];
            args[i] = inputParam is not null && p.Position == inputParam.Position ? DeserializeInput(this.Descriptor.MemberId, p, input, json)
                : docParam is not null && p.Position == docParam.Position ? binder.BindDocument(this.Descriptor.DocumentKind, p.ParameterType, rawDocument)
                : p.ParameterType == this.Descriptor.ScopeType ? scope ?? throw new InvalidOperationException("Missing member scope.")
                : hasCt && p.ParameterType == typeof(CancellationToken) ? ct
                : p.HasDefaultValue ? p.DefaultValue
                : throw new InvalidOperationException($"Member '{this.Descriptor.MemberId}' has unsupported parameter '{p.Name}'.");
        }
        object? result;
        try { result = method.Invoke(target, args); }
        catch (TargetInvocationException ex) when (ex.InnerException is not null) { ExceptionDispatchInfo.Capture(ex.InnerException).Throw(); throw; }
        if (result is not Task task) return result;
        await task.ConfigureAwait(false);
        return method.ReturnType.IsGenericType ? method.ReturnType.GetProperty(nameof(Task<object>.Result))!.GetValue(task) : null;
    }

    private static object? DeserializeInput(string memberId, ParameterInfo p, JToken? input, JsonSerializerSettings json) {
        if ((input is null || input.Type == JTokenType.Null) && p.HasDefaultValue) return p.DefaultValue;
        try {
            var raw = input is null || input.Type == JTokenType.Null ? "{}" : input.ToString(Formatting.None);
            var value = JsonConvert.DeserializeObject(raw, p.ParameterType, json);
            if (value is null && p.HasDefaultValue) return p.DefaultValue;
            if (value is null && p.ParameterType.IsValueType && Nullable.GetUnderlyingType(p.ParameterType) is null)
                throw BridgeOperationExceptions.BadRequest($"Member '{memberId}': input cannot be null for {p.ParameterType.Name}.",
                    [BridgeOperationExceptions.Issue("$.input", "INVALID_INPUT", $"Input cannot be null for {p.ParameterType.Name}.", null)]);
            return value;
        } catch (JsonException ex) {
            throw BridgeOperationExceptions.BadRequest($"Member '{memberId}': input does not match {p.ParameterType.Name}: {ex.Message}",
                [BridgeOperationExceptions.Issue("$.input", "INVALID_INPUT", ex.Message, null)]);
        }
    }
}

public sealed class CsMemberRegistry {
    private readonly ConcurrentDictionary<string, CsMemberBinding> _bindings = new(StringComparer.Ordinal);
    public IReadOnlyCollection<string> RegisteredMemberIds => this._bindings.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray();
    public bool TryGet(string memberId, out CsMemberBinding binding) => this._bindings.TryGetValue(memberId, out binding!);

    public MemberList Describe() => new(Protocol.HostProtocol.ContractVersion, this.RegisteredMemberIds);

    public CsMemberBinding Add(Delegate handler, bool requiresVia = false, bool? revitThread = null, bool? requiresFence = null, string[]? writes = null) =>
        this.RegisterMethod(handler.Method, handler.Target, requiresRevitThread: revitThread, requiresFence: requiresFence,
            pureRead: true, requiresVia: requiresVia, writes: writes);

    public CsMemberBinding RegisterMethod(MethodInfo method, object? target = null, string? memberId = null, bool pureRead = false, bool? requiresRevitThread = null, bool? requiresFence = null, string? experimentalDiagnosticId = null, bool requiresVia = false, string[]? writes = null) {
        if (method is null) throw new ArgumentNullException(nameof(method));
        if (!method.IsStatic && target is null) throw new ArgumentException($"Instance method '{method.Name}' requires a target.", nameof(target));
        var id = memberId ?? CsMemberId.FromMethod(method);
        if (!CsMemberId.IsValid(id)) throw new ArgumentException($"Member ID '{id}' is not a valid canonical 'cs:...' identifier.", nameof(memberId));
        ParameterInfo? input = null, doc = null;
        var docKind = CsMemberDocumentKind.None;
        var hasCt = false;
        Type? scope = null;
        foreach (var p in method.GetParameters()) {
            if (p.ParameterType == typeof(CancellationToken)) { hasCt = !hasCt ? true : throw new InvalidOperationException("Duplicate CancellationToken."); continue; }
            if (p.ParameterType.BaseType?.FullName == "Pe.Revit.Operations.OperationScope") {
                scope = scope is null ? p.ParameterType : throw new InvalidOperationException("Duplicate scope parameter.");
                pureRead = false;
                continue;
            }
            var dk = p.ParameterType.FullName switch {
                "Autodesk.Revit.DB.Document" or "Pe.Revit.Operations.RevitDocument" => CsMemberDocumentKind.Document,
                "Pe.Revit.Operations.ProjectDocument" => CsMemberDocumentKind.ProjectDocument,
                "Pe.Revit.Operations.FamilyDocument" => CsMemberDocumentKind.FamilyDocument,
                _ => CsMemberDocumentKind.None
            };
            if (dk != CsMemberDocumentKind.None) { doc = doc is null ? p : throw new InvalidOperationException("Duplicate document parameter."); docKind = dk; continue; }
            input = input is null ? p : throw new InvalidOperationException($"Method '{method.Name}' accepts at most one input DTO parameter.");
        }
        var ret = method.ReturnType.IsGenericType && method.ReturnType.GetGenericTypeDefinition() == typeof(Task<>) ? method.ReturnType.GetGenericArguments()[0]
            : method.ReturnType == typeof(Task) ? typeof(void) : method.ReturnType;
        var exp = experimentalDiagnosticId ?? ReadExperimental(method) ?? ReadExperimental(method.DeclaringType);
        var binding = new CsMemberBinding(new(id, docKind, pureRead, requiresRevitThread ?? docKind != CsMemberDocumentKind.None, requiresFence ?? (docKind != CsMemberDocumentKind.None && !pureRead && scope?.Name != "TransactRead"), input?.ParameterType, ret, exp, scope, requiresVia, writes), method, target, input, doc, hasCt);
        return this._bindings.TryAdd(id, binding) ? binding : throw new InvalidOperationException($"Member '{id}' is already registered.");
    }

    public CsMemberBinding RegisterDelegate(string memberId, Delegate handler, bool pureRead = false, bool? requiresRevitThread = null, bool? requiresFence = null, string? experimentalDiagnosticId = null) =>
        this.RegisterMethod((handler ?? throw new ArgumentNullException(nameof(handler))).Method, handler.Target, memberId, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding Register<TResult>(string memberId, Func<TResult> handler, bool pureRead = true, bool? requiresRevitThread = null, bool? requiresFence = null, string? experimentalDiagnosticId = null) =>
        this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding Register<TInput, TResult>(string memberId, Func<TInput, TResult> handler, bool pureRead = true, bool? requiresRevitThread = null, bool? requiresFence = null, string? experimentalDiagnosticId = null) =>
        this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    private static string? ReadExperimental(MemberInfo? member) =>
        member?.CustomAttributes
            .Where(a => a.AttributeType.FullName == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute" && a.ConstructorArguments.Count > 0)
            .Select(a => a.ConstructorArguments[0].Value as string)
            .FirstOrDefault(id => !string.IsNullOrWhiteSpace(id));
}

public sealed class CsMemberDispatcher(CsMemberRegistry registry) {
    private static readonly JsonSerializerSettings InputJson = new() {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new DefaultValueResolver { NamingStrategy = new CamelCaseNamingStrategy { ProcessDictionaryKeys = false, OverrideSpecifiedNames = false } },
        Converters = [new StringEnumConverter()]
    };

    public CsMemberRegistry Registry => registry;
    public bool TryResolve(string memberId, out CsMemberBinding binding) => registry.TryGet(memberId, out binding);

    public Task<object?> InvokeAsync(string memberId, JToken? input, object? rawDocument, ICsDocumentBinder binder, IReadOnlyList<string>? optIn = null, CancellationToken cancellationToken = default, object? scope = null, string? via = null) {
        if (!CsMemberId.IsValid(memberId))
            throw BridgeOperationExceptions.BadRequest($"Invalid canonical C# member ID '{memberId}'.", [BridgeOperationExceptions.Issue("$.member", "INVALID_MEMBER_ID", $"Invalid member ID '{memberId}'.", null)]);
        if (!registry.TryGet(memberId, out var binding))
            throw BridgeOperationExceptions.BadRequest($"C# member '{memberId}' is not registered.", [BridgeOperationExceptions.Issue("$.member", "MEMBER_NOT_FOUND", $"C# member '{memberId}' is not registered.", null)]);
        if (binding.Descriptor.ExperimentalDiagnosticId is { } expId && (optIn is null || !optIn.Contains(expId, StringComparer.Ordinal)))
            throw BridgeOperationExceptions.Conflict($"C# member '{memberId}' requires experimental opt-in '{expId}'.", [BridgeOperationExceptions.Issue("$.optIn", "EXPERIMENTAL_OPT_IN_REQUIRED", $"Pass optIn: [\"{expId}\"] to invoke '{memberId}'.", null)]);
        if (binding.Descriptor.RequiresVia && string.IsNullOrWhiteSpace(via))
            throw BridgeOperationExceptions.BadRequest($"'{memberId}' is internal; invoke its derived command.");
        cancellationToken.ThrowIfCancellationRequested();
        return binding.InvokeAsync(input, rawDocument, binder, InputJson, cancellationToken, scope);
    }

    private sealed class DefaultValueResolver : DefaultContractResolver {
        protected override JsonProperty CreatePropertyFromConstructorParameter(JsonProperty? matching, ParameterInfo param) {
            var prop = base.CreatePropertyFromConstructorParameter(matching, param);
            if (param.HasDefaultValue) {
                prop.DefaultValue = param.DefaultValue;
                prop.DefaultValueHandling = DefaultValueHandling.Populate;
                if (matching is not null) { matching.DefaultValue = param.DefaultValue; matching.DefaultValueHandling = DefaultValueHandling.Populate; }
            }
            return prop;
        }
    }
}
