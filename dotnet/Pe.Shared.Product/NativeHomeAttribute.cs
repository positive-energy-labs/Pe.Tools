using System.Collections.Concurrent;
using System.Reflection;

namespace Pe.Shared.Product;

[AttributeUsage(AttributeTargets.Field)]
public sealed class NativeHomeAttribute(string name, string kind = "owner-blob") : Attribute {
    private const BindingFlags HomeFields = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly;

    public string Name { get; } = name;
    public string Kind { get; } = kind;

    public static IEnumerable<(string Name, string Kind, string Key)> ReadDeclarations(IEnumerable<Type> types) {
        foreach (var field in types.SelectMany(type => type.GetFields(HomeFields))) {
            var attribute = field.GetCustomAttributesData()
                .SingleOrDefault(data => data.AttributeType.FullName == typeof(NativeHomeAttribute).FullName);
            if (attribute is null)
                continue;
            var name = (string)attribute.ConstructorArguments[0].Value!;
            var kind = (string)attribute.ConstructorArguments[1].Value!;
            if (!field.IsLiteral || field.GetRawConstantValue() is not string id)
                throw new InvalidOperationException($"[NativeHome(\"{name}\")] on '{field.DeclaringType?.FullName}.{field.Name}' requires a string constant.");
            yield return (name, kind, Key(kind, id));
        }
    }

    public static string Key(string kind, object? id) => kind + ":" + ((kind, id) switch {
        ("machine-file", string folder) => folder,
        ("owner-blob" or "entity", Guid guid) => guid.ToString("D"),
        ("owner-blob" or "entity", string text) when Guid.TryParseExact(text, "D", out var guid) => guid.ToString("D"),
        _ => throw new InvalidOperationException($"Invalid native home id '{id}' for kind '{kind}'.")
    });
}

public static class HomeDoor {
    private const string ScriptOperation = "scripting.execute";
    private static readonly AsyncLocal<(string Operation, IReadOnlyCollection<string> Writes)?> Running = new();
    private static readonly AsyncLocal<bool> WritingRecord = new();
    private static readonly ConcurrentDictionary<Assembly, (string Name, string Key)[]> Declared = new();

    public static IDisposable Enter(string operation, IReadOnlyCollection<string> writes) {
        var outer = Running.Value;
        Running.Value = (operation, writes);
        return new Exit(() => Running.Value = outer);
    }

    public static Action Carry(Action queued) {
        var running = Running.Value;
        return () => {
            var outer = Running.Value;
            Running.Value = running;
            try { queued(); }
            finally { Running.Value = outer; }
        };
    }

    public static void Require(string kind, object id) {
        var key = NativeHomeAttribute.Key(kind, id);
        var names = AppDomain.CurrentDomain.GetAssemblies()
            .Where(assembly => !assembly.IsDynamic && assembly.GetName().Name?.StartsWith("Pe.", StringComparison.Ordinal) == true)
            .SelectMany(assembly => Declared.GetOrAdd(assembly, Homes))
            .Where(home => home.Key == key).Select(home => home.Name).ToList();
        if (names.Count == 0) return;
        if (Running.Value is not (var operation, var writes))
            throw new InvalidOperationException(
                $"No operation is running, so home '{key}' cannot be written. Nothing was written. Write it through an operation that names it in Writes.");
        if (!names.Any(writes.Contains))
            throw new InvalidOperationException(operation == ScriptOperation
                ? $"Operation '{operation}' cannot write home '{key}'. It is a product's stored record, and a script writes none ({string.Join(", ", names)}). Nothing was written. Run the product command that writes it."
                : $"Operation '{operation}' does not declare a write to home '{key}'. Nothing was written. Name the home in the operation's Writes.");
    }

    public static IDisposable RecordWrite(Guid record) {
        Require("owner-blob", record);
        var outer = WritingRecord.Value;
        WritingRecord.Value = true;
        return new Exit(() => WritingRecord.Value = outer);
    }

    public static void RequireRecordWrite(string effect) {
        if (!WritingRecord.Value)
            throw new InvalidOperationException($"{effect} happens only inside a document record write that passed the write door.");
    }

    private static (string Name, string Key)[] Homes(Assembly assembly) {
        Type?[] types;
        try { types = assembly.GetTypes(); }
        catch (ReflectionTypeLoadException exception) { types = exception.Types; }
        return NativeHomeAttribute.ReadDeclarations(types.OfType<Type>())
            .Select(home => (home.Name, home.Key))
            .ToArray();
    }

    private sealed class Exit(Action leave) : IDisposable {
        public void Dispose() => leave();
    }
}
