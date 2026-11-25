using System.Collections.Concurrent;
using System.Reflection;

namespace Pe.Shared.Product;

/// <summary>Expose an owning static field to the offline operation catalog.</summary>
[AttributeUsage(AttributeTargets.Field)]
public sealed class NativeHomeAttribute(string name, string kind = "owner-blob") : Attribute {
    public string Name { get; } = name;
    public string Kind { get; } = kind;

    /// <summary>The home's identity, the same text the generated TS table holds: the kind, then a GUID or a folder name.</summary>
    public static string Key(string kind, object? id) => kind + ":" + ((kind, id) switch {
        ("machine-file", string folder) => folder,
        ("owner-blob" or "entity", Guid guid) => guid.ToString("D"),
        // An OwnerDescriptor, read by its property because this assembly sits below the one that defines it.
        ("owner-blob" or "entity", { } owner) when owner.GetType().GetProperty("Guid")?.GetValue(owner) is Guid guid => guid.ToString("D"),
        _ => throw new InvalidOperationException($"Invalid native home id '{id}' for kind '{kind}'.")
    });
}

/// <summary>
///     The write door (homes ruling 2). A declared home is written only by an operation whose <c>[Op]</c> names it
///     in <c>Writes</c>. Every site that writes a declared home calls <see cref="Require" /> before its first effect.
///     With no operation running, a write to a declared home is refused: no production caller writes one outside an
///     operation, and a test names its homes with <see cref="Enter" />. A blob no <c>[NativeHome]</c> declares, such
///     as the AutoTag settings a ribbon command saves, is not a home, and the door does not judge it.
/// </summary>
public static class HomeDoor {
    private const string ScriptOperation = "scripting.execute";
    private const BindingFlags HomeFields = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly;
    // The running operation travels on the call's own context. Op.ExecuteAsync is the one place a handler is
    // invoked, and a delegate handed to another thread takes the declaration with it through Carry.
    private static readonly AsyncLocal<(string Operation, IReadOnlyCollection<string> Writes)?> Running = new();
    private static readonly AsyncLocal<bool> WritingRecord = new();
    private static readonly ConcurrentDictionary<Assembly, (string Name, string Key)[]> Declared = new();

    public static IDisposable Enter(string operation, IReadOnlyCollection<string> writes) {
        var outer = Running.Value;
        Running.Value = (operation, writes);
        return new Exit(() => Running.Value = outer);
    }

    /// <summary>
    ///     Wraps a delegate that a queue will run on another thread, such as an ExternalEvent handler. Revit runs it
    ///     without the caller's context, so the wrapper restores the declaration that was running at enqueue.
    /// </summary>
    public static Action Carry(Action queued) {
        var running = Running.Value;
        return () => {
            var outer = Running.Value;
            Running.Value = running;
            try { queued(); }
            finally { Running.Value = outer; }
        };
    }

    /// <summary>Throws when the identity is a declared home and no running operation names it.</summary>
    public static void Require(string kind, object id) {
        var key = NativeHomeAttribute.Key(kind, id);
        // The assembly that declares the written home is loaded by now, because its field was just read.
        var names = AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly => !assembly.IsDynamic && assembly.GetName().Name?.StartsWith("Pe.", StringComparison.Ordinal) == true)
            .SelectMany(assembly => Declared.GetOrAdd(assembly, Homes))
            .Where(home => home.Key == key).Select(home => home.Name).ToList();
        // Not a home: a blob no [NativeHome] declares, such as the AutoTag settings a ribbon command saves.
        if (names.Count == 0) return;
        if (Running.Value is not (var operation, var writes))
            throw new InvalidOperationException(
                $"No operation is running, so home '{key}' cannot be written. Nothing was written. Write it through an operation that names it in Writes.");
        if (!names.Any(writes.Contains))
            throw new InvalidOperationException(operation == ScriptOperation
                // A script author cannot edit an [Op], so the refusal names the way in.
                ? $"Operation '{operation}' cannot write home '{key}'. It is a product's stored record, and a script writes none ({string.Join(", ", names)}). Nothing was written. Run the product command that writes it."
                : $"Operation '{operation}' does not declare a write to home '{key}'. Nothing was written. Name the home in the operation's Writes.");
    }

    /// <summary>Passes the door for one document record and marks its write in progress until disposed.</summary>
    public static IDisposable RecordWrite(Guid record) {
        Require("owner-blob", record);
        var outer = WritingRecord.Value;
        WritingRecord.Value = true;
        return new Exit(() => WritingRecord.Value = outer);
    }

    /// <summary>Throws unless a document record write that passed the door is in progress.</summary>
    public static void RequireRecordWrite(string effect) {
        if (!WritingRecord.Value)
            throw new InvalidOperationException($"{effect} happens only inside a document record write that passed the write door.");
    }

    private static (string Name, string Key)[] Homes(Assembly assembly) {
        Type?[] types;
        try { types = assembly.GetTypes(); }
        catch (ReflectionTypeLoadException exception) { types = exception.Types; }
        return types.Where(type => type is not null)
            .SelectMany(type => type!.GetFields(HomeFields))
            .SelectMany(field => field.GetCustomAttributes<NativeHomeAttribute>()
                .Select(home => (home.Name, NativeHomeAttribute.Key(home.Kind, field.IsLiteral ? field.GetRawConstantValue() : field.GetValue(null)))))
            .ToArray();
    }

    private sealed class Exit(Action leave) : IDisposable {
        public void Dispose() => leave();
    }
}
