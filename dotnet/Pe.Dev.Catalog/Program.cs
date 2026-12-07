using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using System.Reflection;

namespace Pe.Dev.Catalog;

/// <summary>
///     Offline projection of the bridge op catalog, plus the native home table: the public-contract
///     authority host-contracts typegen emits. A live session's host.ops.catalog reports only the
///     keys it binds; codegen:verify-live checks those keys against this catalog.
/// </summary>
internal static class Program {
    // Mirror of the SDK op response serializer (SdkOperationReply) so offline catalog JSON matches
    // what a live /ops round-trip yields: camelCase, string enums, nulls omitted.
    private static readonly JsonSerializerSettings JsonSettings = new() {
        NullValueHandling = NullValueHandling.Ignore,
        ContractResolver = new DefaultContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    private static async Task<int> Main(string[] args) {
        if (args is not ([] or ["--out", _])) {
            Console.Error.WriteLine("Usage: Pe.Dev.Catalog [--out <path>]");
            return 10;
        }

        var outPath = args is ["--out", var path] ? path : null;
        var (definitions, nativeHomes, commands) = ReadCatalog();
        var operations = definitions
            .Select(HostOpsCatalogEntry.FromDefinition)
            .OrderBy(entry => entry.Key, StringComparer.Ordinal)
            .ToArray();
        // Each writing op with the identities of the homes it names. A name no [NativeHome] carries stops the catalog.
        var homeKeys = nativeHomes.Values.SelectMany(homes => homes).ToDictionary(home => home.Key, home => home.Value);
        var operationWrites = definitions.Where(definition => definition.Writes.Count > 0)
            .OrderBy(definition => definition.Key, StringComparer.Ordinal)
            .ToDictionary(definition => definition.Key, definition => definition.Writes
                .Select(name => homeKeys.TryGetValue(name, out var key) ? key
                    : throw new InvalidOperationException($"[Op({definition.Key})] writes '{name}', which no [NativeHome] declares."))
                .OrderBy(key => key, StringComparer.Ordinal).ToArray());
        var json = JsonConvert.SerializeObject(
            new { operations, constants = HostOpsCatalogData.ReadConstants(), nativeHomes, operationWrites, commands },
            Formatting.Indented,
            JsonSettings
        );

        if (outPath == null) {
            Console.WriteLine(json);
        } else {
            var fullPath = Path.GetFullPath(outPath);
            Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
            await File.WriteAllTextAsync(fullPath, json);
            Console.WriteLine($"Wrote {operations.Length} operations to {fullPath}");
        }

        return 0;
    }

    private static (IReadOnlyList<HostOperationDefinition>, Dictionary<string, Dictionary<string, string>>, string[]) ReadCatalog() {
        var inputs = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "catalog-metadata-inputs.txt"));
        using var context = new MetadataLoadContext(new PathAssemblyResolver(inputs), coreAssemblyName: "System.Runtime");
        var assemblies = inputs
            .Where(path => Path.GetFileName(path).StartsWith("Pe.", StringComparison.Ordinal))
            .Distinct(StringComparer.Ordinal)
            .Select(context.LoadFromAssemblyPath)
            .ToArray();
        var definitions = new Dictionary<string, HostOperationDefinition>(StringComparer.Ordinal);
        var contractAssemblyName = typeof(OpAttribute).Assembly.GetName().Name;
        foreach (var assembly in assemblies.Where(assembly => IsOrReferences(assembly, contractAssemblyName!))) {
            foreach (var method in assembly.GetTypes().SelectMany(type => type.GetMethods(
                         BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance))) {
                var data = method.GetCustomAttributesData()
                    .SingleOrDefault(attribute => attribute.AttributeType.FullName == typeof(OpAttribute).FullName);
                if (data == null)
                    continue;

                var attribute = OpRegistry.ReadAttribute(data);
                var definition = OpRegistry.Define(attribute, method, ResolveRuntimeType);
                if (!definitions.TryAdd(definition.Key, definition))
                    throw new InvalidOperationException($"Bridge op '{definition.Key}' is registered twice.");
            }
        }

        var app = assemblies.Single(assembly => assembly.GetName().Name == "Pe.App");
        return (definitions.Values.ToArray(), ReadNativeHomes(assemblies), ReadCommands(app));
    }

    private static bool IsOrReferences(Assembly assembly, string name) =>
        assembly.GetName().Name == name || assembly.GetReferencedAssemblies().Any(reference => reference.Name == name);

    /// <summary>Every compiled Pe.App command class: the codes a usage event may carry.</summary>
    private static string[] ReadCommands(Assembly app) =>
        app.GetTypes()
            .Where(type => type is { IsClass: true, IsAbstract: false }
                           && type.GetInterfaces().Any(contract => contract.FullName == "Autodesk.Revit.UI.IExternalCommand"))
            .Select(type => type.Name)
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToArray();

    private static Dictionary<string, Dictionary<string, string>> ReadNativeHomes(IEnumerable<Assembly> assemblies) =>
        assemblies.Where(assembly => IsOrReferences(assembly, typeof(NativeHomeAttribute).Assembly.GetName().Name!))
            .SelectMany(assembly => NativeHomeAttribute.ReadDeclarations(assembly.GetTypes()))
            .OrderBy(home => home.Kind, StringComparer.Ordinal).ThenBy(home => home.Name, StringComparer.Ordinal)
            .GroupBy(home => home.Kind)
            .ToDictionary(group => group.Key, group => group.ToDictionary(home => home.Name, home => home.Key));

    private static Type ResolveRuntimeType(Type metadataType) {
        var assemblyName = metadataType.Assembly.GetName();
        try {
            return Assembly.Load(assemblyName).GetType(metadataType.FullName!, throwOnError: true)!;
        } catch (FileNotFoundException error) {
            throw new InvalidOperationException(
                $"Catalog type '{metadataType.FullName}' from '{assemblyName.Name}' must live in a portable contract assembly.", error);
        }
    }
}
