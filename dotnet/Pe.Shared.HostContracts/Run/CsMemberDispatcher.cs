using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using Pe.Shared.HostContracts.Operations;
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.ExceptionServices;

namespace Pe.Shared.HostContracts.Run;

public enum CsMemberDocumentKind {
    None,
    Document,
    ProjectDocument,
    FamilyDocument
}

public sealed record CsMemberDescriptor(
    string MemberId,
    CsMemberDocumentKind DocumentKind,
    bool PureRead,
    bool RequiresRevitThread,
    bool RequiresFence,
    Type? InputType,
    Type ReturnType,
    string? ExperimentalDiagnosticId = null
);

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
        if (expected is null)
            return;

        var actual = !hasDocument ? "no document" : isFamilyDocument ? "family document" : "project document";
        if (hasDocument && (kind == CsMemberDocumentKind.Document
            || (kind == CsMemberDocumentKind.ProjectDocument && !isFamilyDocument)
            || (kind == CsMemberDocumentKind.FamilyDocument && isFamilyDocument)))
            return;

        var message = $"Member requires a {expected}, but the target document is {actual}.";
        throw BridgeOperationExceptions.BadRequest(
            message,
            [BridgeOperationExceptions.Issue("$", "INVALID_DOCUMENT", message, $"Open a {expected} and retry.")]);
    }
}

public sealed class CsMemberBinding {
    private readonly MethodInfo _method;
    private readonly object? _target;
    private readonly ParameterInfo? _inputParameter;
    private readonly ParameterInfo? _documentParameter;
    private readonly bool _hasCancellationToken;

    internal CsMemberBinding(
        CsMemberDescriptor descriptor,
        MethodInfo method,
        object? target,
        ParameterInfo? inputParameter,
        ParameterInfo? documentParameter,
        bool hasCancellationToken
    ) {
        this.Descriptor = descriptor;
        this._method = method;
        this._target = target;
        this._inputParameter = inputParameter;
        this._documentParameter = documentParameter;
        this._hasCancellationToken = hasCancellationToken;
    }

    public CsMemberDescriptor Descriptor { get; }
    internal string HandlerIdentity => $"{this._method.DeclaringType?.FullName}.{this._method.Name}";

    internal async Task<object?> InvokeAsync(
        JToken? input,
        object? rawDocument,
        ICsDocumentBinder documentBinder,
        JsonSerializerSettings serializerSettings,
        CancellationToken cancellationToken
    ) {
        if (!this._method.IsStatic && this._target is null)
            throw new InvalidOperationException($"Member '{this.Descriptor.MemberId}' has no bound target instance.");

        var parameters = this._method.GetParameters();
        var args = new object?[parameters.Length];

        for (var i = 0; i < parameters.Length; i++) {
            var p = parameters[i];
            if (this._inputParameter is not null && p.Position == this._inputParameter.Position) {
                args[i] = DeserializeInput(this.Descriptor.MemberId, p, input, serializerSettings);
            } else if (this._documentParameter is not null && p.Position == this._documentParameter.Position) {
                args[i] = documentBinder.BindDocument(this.Descriptor.DocumentKind, p.ParameterType, rawDocument);
            } else if (this._hasCancellationToken && p.ParameterType == typeof(CancellationToken)) {
                args[i] = cancellationToken;
            } else if (p.HasDefaultValue) {
                args[i] = p.DefaultValue;
            } else {
                throw new InvalidOperationException(
                    $"Member '{this.Descriptor.MemberId}' has unsupported parameter '{p.Name}' of type '{p.ParameterType.FullName}'.");
            }
        }

        object? result;
        try {
            result = this._method.Invoke(this._target, args);
        } catch (TargetInvocationException ex) when (ex.InnerException is not null) {
            ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
            throw;
        }

        if (result is not Task task)
            return result;

        await task.ConfigureAwait(false);
        var returnType = this._method.ReturnType;
        if (!returnType.IsGenericType)
            return null;
        return returnType.GetProperty(nameof(Task<object>.Result))!.GetValue(task);
    }

    private static object? DeserializeInput(
        string memberId,
        ParameterInfo parameter,
        JToken? input,
        JsonSerializerSettings serializerSettings
    ) {
        var json = input is null || input.Type == JTokenType.Null
            ? "{}"
            : input.ToString(Formatting.None);

        if ((input is null || input.Type == JTokenType.Null) && parameter.HasDefaultValue)
            return parameter.DefaultValue;

        try {
            var deserialized = JsonConvert.DeserializeObject(json, parameter.ParameterType, serializerSettings);
            if (deserialized is null && parameter.HasDefaultValue)
                return parameter.DefaultValue;
            if (deserialized is null && parameter.ParameterType.IsValueType && Nullable.GetUnderlyingType(parameter.ParameterType) is null)
                throw BridgeOperationExceptions.BadRequest(
                    $"Member '{memberId}': input cannot be null for {parameter.ParameterType.Name}.",
                    [BridgeOperationExceptions.Issue("$.input", "INVALID_INPUT", $"Input cannot be null for {parameter.ParameterType.Name}.", null)]);
            return deserialized;
        } catch (JsonException ex) {
            throw BridgeOperationExceptions.BadRequest(
                $"Member '{memberId}': input does not match {parameter.ParameterType.Name}: {ex.Message}",
                [BridgeOperationExceptions.Issue("$.input", "INVALID_INPUT", ex.Message, null)]);
        }
    }
}

public sealed class CsMemberRegistry {
    private readonly ConcurrentDictionary<string, CsMemberBinding> _bindings = new(StringComparer.Ordinal);

    public IReadOnlyCollection<string> RegisteredMemberIds =>
        this._bindings.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray();

    public bool TryGet(string memberId, out CsMemberBinding binding) =>
        this._bindings.TryGetValue(memberId, out binding!);

    public CsMemberBinding RegisterMethod(
        MethodInfo method,
        object? target = null,
        string? memberId = null,
        bool pureRead = false,
        bool? requiresRevitThread = null,
        bool? requiresFence = null,
        string? experimentalDiagnosticId = null
    ) {
        if (method is null) throw new ArgumentNullException(nameof(method));
        if (!method.IsStatic && target is null)
            throw new ArgumentException($"Instance method '{method.DeclaringType?.FullName}.{method.Name}' requires a target instance.", nameof(target));

        var resolvedId = memberId ?? CsMemberId.FromMethod(method);
        if (!CsMemberId.IsValid(resolvedId))
            throw new ArgumentException($"Member ID '{resolvedId}' is not a valid canonical 'cs:...' identifier.", nameof(memberId));

        var (inputParam, docParam, docKind, hasCt) = AnalyzeParameters(method);
        var returnType = UnwrapReturnType(method.ReturnType);
        var resolvedExperimental = experimentalDiagnosticId ?? ReadExperimentalDiagnosticId(method);
        var revitThread = requiresRevitThread ?? (docKind != CsMemberDocumentKind.None);
        var fence = requiresFence ?? (docKind != CsMemberDocumentKind.None && !pureRead);

        var descriptor = new CsMemberDescriptor(
            resolvedId,
            docKind,
            pureRead,
            revitThread,
            fence,
            inputParam?.ParameterType,
            returnType,
            resolvedExperimental
        );
        var binding = new CsMemberBinding(descriptor, method, target, inputParam, docParam, hasCt);
        if (!this._bindings.TryAdd(resolvedId, binding))
            throw new InvalidOperationException($"Member '{resolvedId}' is already registered.");
        return binding;
    }

    public CsMemberBinding Register<TResult>(
        string memberId,
        Func<TResult> handler,
        bool pureRead = true,
        bool requiresRevitThread = false,
        bool requiresFence = false,
        string? experimentalDiagnosticId = null
    ) => this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding Register<TInput, TResult>(
        string memberId,
        Func<TInput, TResult> handler,
        bool pureRead = true,
        bool requiresRevitThread = false,
        bool requiresFence = false,
        string? experimentalDiagnosticId = null
    ) => this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding Register<TInput, TDoc, TResult>(
        string memberId,
        Func<TInput, TDoc, TResult> handler,
        bool pureRead = false,
        bool? requiresRevitThread = null,
        bool? requiresFence = null,
        string? experimentalDiagnosticId = null
    ) => this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding RegisterAsync<TInput, TResult>(
        string memberId,
        Func<TInput, CancellationToken, Task<TResult>> handler,
        bool pureRead = true,
        bool requiresRevitThread = false,
        bool requiresFence = false,
        string? experimentalDiagnosticId = null
    ) => this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding RegisterAsync<TInput, TDoc, TResult>(
        string memberId,
        Func<TInput, TDoc, CancellationToken, Task<TResult>> handler,
        bool pureRead = false,
        bool? requiresRevitThread = null,
        bool? requiresFence = null,
        string? experimentalDiagnosticId = null
    ) => this.RegisterDelegate(memberId, handler, pureRead, requiresRevitThread, requiresFence, experimentalDiagnosticId);

    public CsMemberBinding RegisterDelegate(
        string memberId,
        Delegate handler,
        bool pureRead = false,
        bool? requiresRevitThread = null,
        bool? requiresFence = null,
        string? experimentalDiagnosticId = null
    ) {
        if (handler is null) throw new ArgumentNullException(nameof(handler));
        return this.RegisterMethod(
            handler.Method,
            handler.Target,
            memberId,
            pureRead,
            requiresRevitThread,
            requiresFence,
            experimentalDiagnosticId
        );
    }

    private static (ParameterInfo? Input, ParameterInfo? Document, CsMemberDocumentKind DocKind, bool HasCt) AnalyzeParameters(MethodInfo method) {
        ParameterInfo? input = null;
        ParameterInfo? document = null;
        var docKind = CsMemberDocumentKind.None;
        var hasCt = false;

        foreach (var param in method.GetParameters()) {
            if (param.ParameterType == typeof(CancellationToken)) {
                if (hasCt)
                    throw new InvalidOperationException($"Method '{method.Name}' has multiple CancellationToken parameters.");
                hasCt = true;
                continue;
            }
            var detectedDoc = DetectDocumentKind(param.ParameterType);
            if (detectedDoc != CsMemberDocumentKind.None) {
                if (document is not null)
                    throw new InvalidOperationException($"Method '{method.Name}' has multiple document parameters.");
                document = param;
                docKind = detectedDoc;
                continue;
            }
            if (input is not null)
                throw new InvalidOperationException(
                    $"Method '{method.DeclaringType?.FullName}.{method.Name}' accepts at most one JSON input DTO parameter beside document and CancellationToken.");
            input = param;
        }
        return (input, document, docKind, hasCt);
    }

    private static CsMemberDocumentKind DetectDocumentKind(Type type) => type.FullName switch {
        "Autodesk.Revit.DB.Document" => CsMemberDocumentKind.Document,
        "Pe.Revit.Operations.RevitDocument" => CsMemberDocumentKind.Document,
        "Pe.Revit.Operations.ProjectDocument" => CsMemberDocumentKind.ProjectDocument,
        "Pe.Revit.Operations.FamilyDocument" => CsMemberDocumentKind.FamilyDocument,
        _ => CsMemberDocumentKind.None
    };

    private static Type UnwrapReturnType(Type returnType) {
        if (returnType.IsGenericType && returnType.GetGenericTypeDefinition() == typeof(Task<>))
            return returnType.GetGenericArguments()[0];
        if (returnType == typeof(Task))
            return typeof(void);
        return returnType;
    }

    private static string? ReadExperimentalDiagnosticId(MethodInfo method) =>
        ReadExperimentalFrom(method) ?? ReadExperimentalFrom(method.DeclaringType);

    private static string? ReadExperimentalFrom(MemberInfo? member) {
        if (member is null) return null;
        foreach (var attr in member.CustomAttributes) {
            if (attr.AttributeType.FullName == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute"
                && attr.ConstructorArguments.Count > 0
                && attr.ConstructorArguments[0].Value is string id
                && !string.IsNullOrWhiteSpace(id))
                return id;
        }
        return null;
    }
}

public sealed class CsMemberDispatcher(CsMemberRegistry registry) {
    private static readonly JsonSerializerSettings InputJsonSettings = new() {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new RunInputContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    public CsMemberRegistry Registry => registry;

    public bool TryResolve(string memberId, out CsMemberBinding binding) =>
        registry.TryGet(memberId, out binding);

    public Task<object?> InvokeAsync(
        string memberId,
        JToken? input,
        object? rawDocument,
        ICsDocumentBinder documentBinder,
        IReadOnlyList<string>? optIn = null,
        CancellationToken cancellationToken = default
    ) {
        if (!CsMemberId.IsValid(memberId))
            throw BridgeOperationExceptions.BadRequest(
                $"Invalid canonical C# member ID '{memberId}'.",
                [BridgeOperationExceptions.Issue("$.member", "INVALID_MEMBER_ID", $"Invalid member ID '{memberId}'.", null)]);

        if (!registry.TryGet(memberId, out var binding))
            throw BridgeOperationExceptions.BadRequest(
                $"C# member '{memberId}' is not registered.",
                [BridgeOperationExceptions.Issue("$.member", "MEMBER_NOT_FOUND", $"C# member '{memberId}' is not registered.", null)]);

        if (binding.Descriptor.ExperimentalDiagnosticId is { } expId) {
            var optedIn = optIn is not null && optIn.Any(id => string.Equals(id, expId, StringComparison.Ordinal));
            if (!optedIn)
                throw BridgeOperationExceptions.Conflict(
                    $"C# member '{memberId}' requires experimental opt-in '{expId}'.",
                    [BridgeOperationExceptions.Issue("$.optIn", "EXPERIMENTAL_OPT_IN_REQUIRED", $"Pass optIn: [\"{expId}\"] to invoke '{memberId}'.", null)]);
        }

        cancellationToken.ThrowIfCancellationRequested();
        return binding.InvokeAsync(input, rawDocument, documentBinder, InputJsonSettings, cancellationToken);
    }

    private sealed class RunInputContractResolver : DefaultContractResolver {
        protected override JsonProperty CreatePropertyFromConstructorParameter(
            JsonProperty? matchingMemberProperty,
            ParameterInfo parameterInfo
        ) {
            var property = base.CreatePropertyFromConstructorParameter(matchingMemberProperty, parameterInfo);
            if (parameterInfo.HasDefaultValue) {
                property.DefaultValue = parameterInfo.DefaultValue;
                property.DefaultValueHandling = DefaultValueHandling.Populate;
                if (matchingMemberProperty is not null) {
                    matchingMemberProperty.DefaultValue = parameterInfo.DefaultValue;
                    matchingMemberProperty.DefaultValueHandling = DefaultValueHandling.Populate;
                }
            }
            return property;
        }
    }
}
