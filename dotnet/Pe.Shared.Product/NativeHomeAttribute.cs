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
///     The write door (homes ruling 2). A running operation may write only the homes its <c>[Op]</c> names in
///     <c>Writes</c>. Every site that writes a declared home calls <see cref="Require" /> before its first effect.
///     Code that runs outside an operation, such as a ribbon command or a test, has no declaration and passes.
/// </summary>
public static class HomeDoor {
    private const BindingFlags HomeFields = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly;
    // The running operation travels on the call's own context: Op.ExecuteAsync is the one place a handler is invoked.
    private static readonly AsyncLocal<(string Operation, IReadOnlyCollection<string> Writes)?> Running = new();
    private static readonly ConcurrentDictionary<Assembly, (string Name, string Key)[]> Declared = new();

    public static IDisposable Enter(string operation, IReadOnlyCollection<string> writes) {
        var outer = Running.Value;
        Running.Value = (operation, writes);
        return new Exit(outer);
    }

    /// <summary>Throws when an operation is running and names no home with this identity.</summary>
    public static void Require(string kind, object id) {
        if (Running.Value is not (var operation, var writes)) return;
        var key = NativeHomeAttribute.Key(kind, id);
        // The assembly that declares the written home is loaded by now, because its field was just read.
        var named = AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly => !assembly.IsDynamic && assembly.GetName().Name?.StartsWith("Pe.", StringComparison.Ordinal) == true)
            .SelectMany(assembly => Declared.GetOrAdd(assembly, Homes))
            .Any(home => home.Key == key && writes.Contains(home.Name));
        if (!named)
            throw new InvalidOperationException(
                $"Operation '{operation}' does not declare a write to home '{key}'. Nothing was written. Name the home in the operation's Writes.");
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

    private sealed class Exit((string, IReadOnlyCollection<string>)? outer) : IDisposable {
        public void Dispose() => Running.Value = outer;
    }
}
