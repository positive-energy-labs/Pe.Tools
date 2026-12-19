using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.ExceptionServices;

namespace Pe.Shared.HostContracts.Operations;

public enum OpCost {
    Cheap,
    Bounded,
    Expensive,
    Mutation
}

/// <summary>Acquisition boundary, independent of the active document requirement.</summary>
public enum OpSubject { Unset = 0, None, Document, FamilyDocument, View, Elements, System, Region, Session }
[Flags]
public enum OpTouches { Unset = 0, Metadata = 1, Topology = 2, Geometry = 4 }
/// <summary>
///     Closed. An op does not declare its effect: it is the scope type in the handler's signature
///     (Pe.Revit.Operations.TransactRead, SessionWrite, ModelWrite, Navigate or Handoff). No scope means Read.
/// </summary>
public enum OpEffect { Unset = 0, Read, TransactRead, SessionWrite, ModelWrite, Navigate, Handoff }
public enum OpCardinality { One, Many }

public enum OpTier {
    Default,
    Escalation,
    Expert
}

/// <summary>Who may run an op: anyone, or only the person. Pea neither finds nor runs a Human op.</summary>
[JsonConverter(typeof(StringEnumConverter))]
public enum OpActor {
    Any,
    Human
}

public enum OpThread {
    Any,
    Revit
}

[AttributeUsage(AttributeTargets.Method)]
public sealed class OpAttribute(string key, OpSubject subject, OpTouches touches) : Attribute {
    public string Key { get; } = key;
    public string? Title { get; init; }
    public required string Does { get; init; }
    public string[]? Finds { get; init; }
    /// <summary>The native homes this op writes, by <c>[NativeHome]</c> name. <c>HomeDoor</c> refuses a write to any other.</summary>
    public string[]? Writes { get; init; }
    public OpSubject Subject { get; } = subject;
    public OpTouches Touches { get; } = touches;
    public OpCardinality Cardinality { get; init; } = OpCardinality.One;
    public bool Internal { get; init; }
    public OpCost Cost { get; init; } = OpCost.Cheap;
    public OpTier Tier { get; init; } = OpTier.Escalation;
    public string? Example { get; init; }
    public bool IsPublic { get; init; } = true;
    public OpThread Thread { get; init; } = OpThread.Any;
    /// <summary>The full metadata contract stored in the exported artifact, separate from its bounded RPC receipt.</summary>
    public Type? ArtifactMetadata { get; init; }
    internal OpActor? DeclaredActor { get; set; }
    public OpActor Actor { get => this.DeclaredActor ?? OpActor.Any; init => this.DeclaredActor = value; }
}

public sealed class Op {
    private static readonly JsonSerializerSettings JsonSettings = new() {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new OpRequestContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    private readonly MethodInfo _method;
    private readonly object? _target;

    internal Op(HostOperationDefinition definition, MethodInfo method, object? target, OpThread thread) {
        this.Definition = definition;
        this._method = method;
        this._target = target;
        this.Thread = definition.Needs == OpNeeds.Nothing ? thread : OpThread.Revit;
    }

    public HostOperationDefinition Definition { get; }
    public string Key => this.Definition.Key;
    public OpThread Thread { get; }

    internal bool SameHandler(Op other) => this._method == other._method;

    /// <summary>
    ///     The one invocation point. <paramref name="scope" /> is the Pe.Revit.Operations scope for this op's effect,
    ///     built by the runner, which reads it back afterwards to state what the call touched. A Read gets none.
    /// </summary>
    public async Task<object?> ExecuteAsync(string payloadJson, object? document, object? scope, CancellationToken cancellationToken, string? derivedCommand = null) {
        OpCallGate.Require(this.Definition, derivedCommand, payloadJson);
        object? request;
        try {
            request = JsonConvert.DeserializeObject(payloadJson, this.Definition.RequestType, JsonSettings);
        } catch (JsonException exception) {
            throw BridgeOperationExceptions.BadRequest(
                $"Bridge op '{this.Key}': request does not match {this.Definition.RequestType.Name}: {exception.Message}"
            );
        }

        if (request is null)
            throw BridgeOperationExceptions.BadRequest(
                $"Bridge op '{this.Key}': request payload is null or empty; expected {this.Definition.RequestType.Name}."
            );
        if (!this._method.IsStatic && this._target == null)
            throw new InvalidOperationException($"Bridge op '{this.Key}' has no bound handler instance.");

        var arguments = new List<object?> { request };
        if (this.Definition.Needs != OpNeeds.Nothing)
            arguments.Add(document ?? throw new InvalidOperationException($"Bridge op '{this.Key}' has no resolved document."));
        if (this.Definition.Effect != OpEffect.Read)
            arguments.Add(scope ?? throw new InvalidOperationException($"Bridge op '{this.Key}' was handed no {this.Definition.Effect} scope."));
        if (this._method.GetParameters().Last().ParameterType == typeof(CancellationToken))
            arguments.Add(cancellationToken);
        object? result;
        // Set inside this async method, so it never leaks to the caller. It reaches the handler on this thread
        // only: a handler that queues work to another thread wraps the delegate in HomeDoor.Carry.
        using var door = Pe.Shared.Product.HomeDoor.Enter(this.Key, this.Definition.Writes);
        try {
            result = this._method.Invoke(this._target, arguments.ToArray());
        } catch (TargetInvocationException exception) when (exception.InnerException != null) {
            ExceptionDispatchInfo.Capture(exception.InnerException).Throw();
            throw;
        }

        if (result is not Task task)
            return result;

        await task.ConfigureAwait(false);
        return task.GetType().GetProperty(nameof(Task<object>.Result))!.GetValue(task);
    }
}

public static class OpRegistry {
    private static readonly ConcurrentDictionary<string, Op> Registered = new(StringComparer.Ordinal);

    public static IEnumerable<Op> All => Registered.Values.OrderBy(op => op.Key, StringComparer.Ordinal);

    public static bool TryGet(string key, out Op op) => Registered.TryGetValue(key, out op!);

    public static int RegisterFromLoadedPeAssemblies() => RegisterFrom(
        AppDomain.CurrentDomain.GetAssemblies().Where(CanDeclareOperations).ToArray()
    );

    /// <summary>Whether a product assembly can declare operations, including when read as metadata.</summary>
    public static bool CanDeclareOperations(Assembly assembly) {
        if (assembly.IsDynamic || assembly.GetName().Name?.StartsWith("Pe.", StringComparison.Ordinal) != true)
            return false;

        // Avoid reflecting across optional feature dependencies on every bridge reconnect.
        var contractsName = typeof(OpRegistry).Assembly.GetName().Name;
        return assembly.GetName().Name == contractsName
               || assembly.GetReferencedAssemblies().Any(reference => reference.Name == contractsName);
    }

    public static int RegisterFrom(params Assembly[] assemblies) {
        var discovered = Discover(assemblies, null);
        Commit(discovered);
        return discovered.Count;
    }

    public static int Bind(params object[] handlers) {
        var discovered = new Dictionary<string, Op>(StringComparer.Ordinal);
        foreach (var handler in handlers) {
            foreach (var method in handler.GetType().GetMethods(
                         BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)) {
                var attribute = GetOpAttribute(method);
                if (attribute != null)
                    Add(discovered, Create(attribute, method, handler));
            }
        }

        Commit(discovered);
        return discovered.Count;
    }

    private static Dictionary<string, Op> Discover(IEnumerable<Assembly> assemblies, object? target) {
        var discovered = new Dictionary<string, Op>(StringComparer.Ordinal);
        foreach (var assembly in assemblies) {
            foreach (var type in assembly.GetTypes()) {
                foreach (var method in type.GetMethods(
                             BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance)) {
                    var attribute = GetOpAttribute(method);
                    if (attribute != null)
                        Add(discovered, Create(attribute, method, target));
                }
            }
        }

        return discovered;
    }

    private static void Commit(Dictionary<string, Op> discovered) {
        foreach (var op in discovered.Values)
            Validate(op);
        foreach (var op in discovered.Values)
            Registered.AddOrUpdate(op.Key, op, (_, current) => current.SameHandler(op) ? op :
                throw new InvalidOperationException($"Bridge op '{op.Key}' is registered twice with different handlers."));
    }

    private static void Add(Dictionary<string, Op> discovered, Op op) {
        if (discovered.TryGetValue(op.Key, out var existing) && !existing.SameHandler(op))
            throw new InvalidOperationException($"Bridge op '{op.Key}' is registered twice with different handlers.");
        discovered[op.Key] = op;
    }

    private static OpAttribute? GetOpAttribute(MethodInfo method) {
        var data = method.CustomAttributes.SingleOrDefault(attribute => attribute.AttributeType == typeof(OpAttribute));
        return data == null ? null : ReadAttribute(data);
    }

    public static OpAttribute ReadAttribute(CustomAttributeData data) {
        object? Named(string name) => data.NamedArguments
            .SingleOrDefault(argument => argument.MemberName == name).TypedValue.Value;
        string[]? Strings(string name) => Named(name) is IReadOnlyCollection<CustomAttributeTypedArgument> values
            ? values.Select(value => (string)value.Value!).ToArray()
            : null;
        int EnumValue(string name, int fallback) => Named(name) is { } value ? Convert.ToInt32(value) : fallback;

        return new OpAttribute(
            (string)data.ConstructorArguments[0].Value!,
            (OpSubject)Convert.ToInt32(data.ConstructorArguments[1].Value),
            (OpTouches)Convert.ToInt32(data.ConstructorArguments[2].Value)) {
            Title = Named(nameof(OpAttribute.Title)) as string,
            Does = Named(nameof(OpAttribute.Does)) as string
                   ?? throw new InvalidOperationException("[Op] requires Does."),
            Finds = Strings(nameof(OpAttribute.Finds)),
            Writes = Strings(nameof(OpAttribute.Writes)),
            Cardinality = (OpCardinality)EnumValue(nameof(OpAttribute.Cardinality), 0),
            Internal = Named(nameof(OpAttribute.Internal)) as bool? ?? false,
            Cost = (OpCost)EnumValue(nameof(OpAttribute.Cost), (int)OpCost.Cheap),
            Tier = (OpTier)EnumValue(nameof(OpAttribute.Tier), (int)OpTier.Escalation),
            Example = Named(nameof(OpAttribute.Example)) as string,
            IsPublic = Named(nameof(OpAttribute.IsPublic)) as bool? ?? true,
            Thread = (OpThread)EnumValue(nameof(OpAttribute.Thread), (int)OpThread.Any),
            ArtifactMetadata = Named(nameof(OpAttribute.ArtifactMetadata)) as Type,
            // Left unset when the attribute names no Actor, so Define can require one of a write.
            DeclaredActor = Named(nameof(OpAttribute.Actor)) is { } actor ? (OpActor)Convert.ToInt32(actor) : null
        };
    }

    private static Op Create(OpAttribute attribute, MethodInfo method, object? target) {
        return new Op(Define(attribute, method), method, target, attribute.Thread);
    }

    public static HostOperationDefinition Define(
        OpAttribute attribute,
        MethodInfo method,
        Func<Type, Type>? resolveRuntimeType = null
    ) {
        var parameters = method.GetParameters();
        var responseType = method.ReturnType.IsGenericType
                           && method.ReturnType.GetGenericTypeDefinition().FullName == typeof(Task<>).FullName
            ? method.ReturnType.GetGenericArguments()[0]
            : method.ReturnType;
        // (request[, document][, scope][, CancellationToken]). The middle two are told apart by type, in that order.
        var hasCancellationToken = parameters.Length > 1
                                   && parameters[^1].ParameterType.FullName == typeof(CancellationToken).FullName;
        var middle = parameters.Skip(1).Take(parameters.Length - 1 - (hasCancellationToken ? 1 : 0))
            .Select(parameter => parameter.ParameterType).ToList();
        var effect = middle.Count == 0 ? OpEffect.Read : GetEffect(middle[^1]);
        if (effect != OpEffect.Read) middle.RemoveAt(middle.Count - 1);
        var signatureIsValid = parameters.Length >= 1 && middle.Count <= 1
                               && responseType.FullName != typeof(void).FullName
                               && method.ReturnType.FullName != typeof(Task).FullName;
        if (!signatureIsValid)
            throw new InvalidOperationException(
                $"[Op(\"{attribute.Key}\")] on '{method.DeclaringType?.FullName}.{method.Name}' must return TResponse or Task<TResponse> and accept a request, optional RevitDocument/ProjectDocument/FamilyDocument, optional operation scope, and optional CancellationToken, in that order."
            );
        var needs = GetNeeds(middle.SingleOrDefault());

        resolveRuntimeType ??= type => type;
        var definition = Define(
            attribute,
            resolveRuntimeType(parameters[0].ParameterType),
            resolveRuntimeType(responseType),
            needs,
            effect
        );
        return definition with {
            ArtifactMetadataType = attribute.ArtifactMetadata is { } artifact ? resolveRuntimeType(artifact) : null
        };
    }

    /// <summary>The effect is the scope type, by name: this assembly references no Revit, and typegen reads metadata only.</summary>
    private static OpEffect GetEffect(Type parameter) => parameter.FullName switch {
        "Pe.Revit.Operations.TransactRead" => OpEffect.TransactRead,
        "Pe.Revit.Operations.SessionWrite" => OpEffect.SessionWrite,
        "Pe.Revit.Operations.ModelWrite" => OpEffect.ModelWrite,
        "Pe.Revit.Operations.Navigate" => OpEffect.Navigate,
        "Pe.Revit.Operations.Handoff" => OpEffect.Handoff,
        _ => OpEffect.Read
    };

    private static OpNeeds GetNeeds(Type? documentParameter) => documentParameter?.FullName switch {
        null => OpNeeds.Nothing,
        "Pe.Revit.Operations.RevitDocument" => OpNeeds.Document,
        "Pe.Revit.Operations.ProjectDocument" => OpNeeds.ProjectDocument,
        "Pe.Revit.Operations.FamilyDocument" => OpNeeds.FamilyDocument,
        _ => throw new InvalidOperationException(
            $"Unsupported [Op] document parameter '{documentParameter.FullName}'; use RevitDocument, ProjectDocument, or FamilyDocument.")
    };

    public static HostOperationDefinition Define(
        OpAttribute attribute,
        Type requestType,
        Type responseType,
        OpNeeds needs = OpNeeds.Nothing,
        OpEffect effect = OpEffect.Read
    ) {
        var writes = effect is OpEffect.SessionWrite or OpEffect.ModelWrite;
        var mutates = writes || effect is OpEffect.Navigate or OpEffect.Handoff;
        if (mutates && attribute.DeclaredActor is null)
            throw new InvalidOperationException($"[Op({attribute.Key})] must declare Actor for mutation.");
        if (!writes && attribute.Writes is { Length: > 0 })
            throw new InvalidOperationException($"[Op({attribute.Key})] names Writes but takes no SessionWrite or ModelWrite scope.");
        var metadata = HostOperationAgentMetadata.Create(
            attribute.Does,
            attribute.Finds,
            mutates ? HostOperationIntent.Mutate : HostOperationIntent.Read,
            (HostOperationCostTier)attribute.Cost,
            attribute.Tier switch {
                OpTier.Default => HostOperationVisibility.DefaultVisible,
                OpTier.Expert => HostOperationVisibility.ExpertOnly,
                _ => HostOperationVisibility.EscalationVisible
            },
            attribute.Example == null
                ? null
                : [new HostOperationRequestExample("example", "Example request.", attribute.Example)]
        );
        var definition = new HostOperationDefinition(
            attribute.Key,
            requestType,
            responseType,
            attribute.Subject, attribute.Touches, effect,
            attribute.IsPublic,
            attribute.Title,
            metadata,
            needs,
            attribute.Actor,
            attribute.ArtifactMetadata,
            attribute.Cardinality,
            attribute.Internal
        ) { Writes = attribute.Writes ?? [] };
        Validate(definition);
        return definition;
    }

    private static readonly JsonSerializerSettings StrictRequestJsonSettings = new() {
        MissingMemberHandling = MissingMemberHandling.Error,
        ContractResolver = new OpRequestContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    private static void Validate(Op op) {
        Validate(op.Definition);
    }

    private static void Validate(HostOperationDefinition definition) {
        var errors = new List<string>();
        if (string.IsNullOrWhiteSpace(definition.Key))
            errors.Add("operation key is required.");

        var metadata = definition.AgentMetadata;
        foreach (var example in metadata.RequestExamples)
            ValidateRequestJson(definition, $"request example '{example.Name}'", example.Json, errors);
        if (metadata.SafeDefaultRequestJson is { } safeDefault)
            ValidateRequestJson(definition, "safe default request", safeDefault, errors);

        if (definition.IsPublic) {
            var dotIndex = definition.Key.IndexOf(".", StringComparison.Ordinal);
            var topLevel = dotIndex < 0 ? definition.Key : definition.Key[..dotIndex];
            if (topLevel is "rvt" or "rfa" or "rvtrfa")
                errors.Add($"{definition.Key}: document kind must be metadata, not a top-level route family.");
            if (definition.Key.StartsWith("revit.", StringComparison.Ordinal) && !IsValidPublicRevitKey(definition.Key))
                errors.Add($"{definition.Key}: Revit public keys must follow revit.<layer>.<noun>[.<variant>].");
        }

        if (errors.Count != 0)
            throw new InvalidOperationException(
                $"Invalid bridge operation:{Environment.NewLine}  {string.Join($"{Environment.NewLine}  ", errors)}"
            );
    }

    private static void ValidateRequestJson(
        HostOperationDefinition definition,
        string label,
        string json,
        List<string> errors
    ) {
        try {
            JsonConvert.DeserializeObject(json, definition.RequestType, StrictRequestJsonSettings);
        } catch (Exception exception) {
            errors.Add($"{definition.Key}: {label} does not deserialize to {definition.RequestType.Name}: {exception.Message}");
        }
    }

    private static bool IsValidPublicRevitKey(string key) {
        var parts = key.Split('.');
        return parts.Length is >= 3 and <= 4
               && parts[0] == "revit"
               && parts[1] is "glance" or "context" or "catalog" or "matrix" or "detail" or "resolve" or "apply"
               && !string.IsNullOrWhiteSpace(parts[2])
               && (parts.Length == 3 || !string.IsNullOrWhiteSpace(parts[3]));
    }
}

public sealed record HostOpsCatalogEntry(
    string Key,
    string? DisplayName,
    string Intent,
    string CostTier,
    string Visibility,
    string Needs,
    string Description,
    IReadOnlyList<string> SearchTerms,
    IReadOnlyList<HostOperationRequestExample> RequestExamples,
    string? SafeDefaultRequestJson,
    IReadOnlyList<string> CallGuidance,
    string RequestSchemaJson,
    string ResponseSchemaJson,
    string Actor,
    bool UsesTransactions,
    string? ArtifactSchemaJson = null,
    string Subject = "None", string Touches = "Metadata", string Effect = "Read",
    string Cardinality = "One", bool Internal = false, bool RollsBack = false,
    bool AllowsFind = false
) {
    /// <summary>The offline catalog row projected by Pe.Dev.Catalog. A live session reports keys only.</summary>
    public static HostOpsCatalogEntry FromDefinition(HostOperationDefinition definition) {
        var metadata = definition.AgentMetadata;
        return new HostOpsCatalogEntry(
            definition.Key,
            definition.DisplayName,
            metadata.Intent.ToString(),
            metadata.CostTier.ToString(),
            metadata.Visibility.ToString(),
            definition.Needs switch {
                OpNeeds.Document => "document",
                OpNeeds.ProjectDocument => "project-document",
                OpNeeds.FamilyDocument => "family-document",
                _ => "nothing"
            },
            metadata.Description,
            metadata.SearchTerms,
            metadata.RequestExamples,
            metadata.SafeDefaultRequestJson,
            metadata.CallGuidance,
            BridgeOpSchemaGenerator.GetRequestSchemaJson(definition.RequestType),
            BridgeOpSchemaGenerator.GetResponseSchemaJson(definition.ResponseType),
            definition.Actor.ToString().ToLowerInvariant(),
            definition.UsesTransactions,
            definition.ArtifactMetadataType is { } artifact ? BridgeOpSchemaGenerator.GetResponseSchemaJson(artifact) : null,
            definition.Subject.ToString(), definition.Touches.ToString(), definition.Effect.ToString(),
            definition.Cardinality.ToString(), definition.Internal, definition.RollsBack,
            definition.AllowsFind
        );
    }
}

/// <summary>
///     The live answer of `host.ops.catalog`: the keys this session binds and the host contract it
///     speaks. The host takes every row's metadata from its generated catalog.
/// </summary>
public sealed record HostOpsCatalogData(
    int HostContractVersion,
    IReadOnlyList<string> Keys
) {
    /// <summary>
    ///     Public const fields of each contract-constants class, keyed by camel-cased class and field name,
    ///     for the offline catalog that typegen emits as `export const`s.
    /// </summary>
    public static IReadOnlyDictionary<string, IReadOnlyDictionary<string, object>> ReadConstants() {
        var result =
        new[] { typeof(Scripting.ScriptPodSourceBounds), typeof(Scripting.ScriptPodMemberBounds), typeof(Pe.Shared.RevitData.ParameterValueApplyBounds) }.OrderBy(type => type.Name, StringComparer.Ordinal).ToDictionary(
            type => CamelCase(type.Name),
            type => (IReadOnlyDictionary<string, object>)type
                .GetFields(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static)
                .Where(field => field.IsLiteral)
                .OrderBy(field => field.MetadataToken)
                .ToDictionary(field => CamelCase(field.Name), field => field.GetRawConstantValue()!));
        foreach (var type in new[] { typeof(OpSubject), typeof(OpTouches), typeof(OpEffect), typeof(OpCardinality), typeof(OpCost) })
            result.Add(CamelCase(type.Name), Enum.GetNames(type).ToDictionary(name => name, name => (object)name));
        return result;
    }

    private static string CamelCase(string name) => char.ToLowerInvariant(name[0]) + name.Substring(1);
}

public static class OpDocumentGate {
    public static void Require(OpNeeds needs, bool hasDocument, bool isFamilyDocument) {
        var expected = needs switch {
            OpNeeds.Document => "Revit document",
            OpNeeds.ProjectDocument => "project document",
            OpNeeds.FamilyDocument => "family document",
            _ => null
        };
        if (expected == null)
            return;

        var actual = !hasDocument ? "no document" : isFamilyDocument ? "family document" : "project document";
        if (hasDocument && (needs == OpNeeds.Document
                            || needs == OpNeeds.ProjectDocument && !isFamilyDocument
                            || needs == OpNeeds.FamilyDocument && isFamilyDocument))
            return;

        var message = $"Operation requires a {expected}, but the active document is {actual}.";
        throw BridgeOperationExceptions.BadRequest(
            message,
            [BridgeOperationExceptions.Issue("$", "InvalidRequest", message, $"Open a {expected} and retry.")]);
    }
}

/// <summary>The private bridge accepts internal leaves only with host-owned command provenance.</summary>
public static class OpCallGate {
    public static void Require(HostOperationDefinition definition, string? derivedCommand, string? payloadJson = null) {
        if (definition.Internal && string.IsNullOrWhiteSpace(derivedCommand))
            throw BridgeOperationExceptions.BadRequest($"'{definition.Key}' is internal; invoke its derived command.");
        // Rule: a plain read may not dump whole-model geometry, so a Document-subject Read touching Geometry needs a
        // narrower subject. A TransactRead is exempt: it rolls back, and proving restoration needs a whole-model
        // baseline (rehearsal.native-run's pre-scan). What still holds: a TransactRead answers its op's typed outcome,
        // never a raw geometry dump; hold any future Document+Geometry TransactRead to that in review.
        if (definition.Effect is OpEffect.Read
            && definition.Touches.HasFlag(OpTouches.Geometry) && definition.Subject == OpSubject.Document
            && definition.Needs != OpNeeds.FamilyDocument)
        {
            throw BridgeOperationExceptions.BadRequest($"'{definition.Key}' requires a narrower geometry subject.");
        }
    }
}
