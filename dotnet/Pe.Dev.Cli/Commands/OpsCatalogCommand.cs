using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using System.Reflection;

namespace Pe.Dev.Cli;

/// <summary>
///     Offline projection of the bridge op catalog — the same entries a live session's
///     host.ops.catalog serves, plus the native home table. Powers host-contracts
///     typegen without a running host; live sessions verify the projection (codegen:verify-live)
///     rather than generate it.
/// </summary>
internal static class OpsCatalogCommand {
    private const BindingFlags HomeFields = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly;
    // Mirror of the bridge response serializer (BridgeAgent) so offline catalog JSON matches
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

    public static async Task<int> RunAsync(IReadOnlyList<string> args) {
        string? outPath = null;
        for (var index = 0; index < args.Count; index++) {
            if (args[index] != "--out")
                continue;
            if (index + 1 >= args.Count) {
                Console.Error.WriteLine("Missing value for --out.");
                return 10;
            }

            outPath = args[index + 1];
        }

        // [FieldOptions] request properties emit their registered value-domain descriptor.
        Pe.Revit.SettingsRuntime.Json.ValueDomains.SettingsValueDomainBootstrap.RegisterDefaults();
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
        var baseDirectory = AppContext.BaseDirectory;
        var resolverPaths = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator)
            .Concat(Directory.EnumerateFiles(baseDirectory, "*.dll"))
            .Concat(FindRevitReferenceAssemblies())
            .Distinct(StringComparer.OrdinalIgnoreCase);
        using var context = new MetadataLoadContext(new PathAssemblyResolver(resolverPaths));
        var definitions = new Dictionary<string, HostOperationDefinition>(StringComparer.Ordinal);
        foreach (var fileName in new[] {
                     "Pe.Shared.HostContracts.dll",
                     "Pe.Revit.Global.dll",
                     "Pe.Revit.Scripting.dll",
                     "Pe.App.dll"
                 }) {
            var assembly = context.LoadFromAssemblyPath(Path.Combine(baseDirectory, fileName));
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

        return (definitions.Values.ToArray(), ReadNativeHomes(context, baseDirectory), ReadCommands(context, baseDirectory));
    }

    /// <summary>Every compiled Pe.App command class: the codes a usage event may carry.</summary>
    private static string[] ReadCommands(MetadataLoadContext context, string directory) =>
        context.LoadFromAssemblyPath(Path.Combine(directory, "Pe.App.dll")).GetTypes()
            .Where(type => type is { IsClass: true, IsAbstract: false }
                           && type.GetInterfaces().Any(contract => contract.FullName == "Autodesk.Revit.UI.IExternalCommand"))
            .Select(type => type.Name)
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToArray();

    private static Dictionary<string, Dictionary<string, string>> ReadNativeHomes(MetadataLoadContext context, string directory) =>
        Directory.EnumerateFiles(directory, "Pe.*.dll")
            .Select(context.LoadFromAssemblyPath)
            .SelectMany(assembly => assembly.GetTypes())
            .SelectMany(type => type.GetFields(HomeFields))
            .SelectMany(field => field.GetCustomAttributesData()
                .Where(attribute => attribute.AttributeType.FullName == typeof(NativeHomeAttribute).FullName)
                .Select(attribute => (Field: field, Name: (string)attribute.ConstructorArguments[0].Value!,
                    Kind: (string)attribute.ConstructorArguments[1].Value!)))
            .OrderBy(home => home.Kind, StringComparer.Ordinal).ThenBy(home => home.Name, StringComparer.Ordinal)
            .GroupBy(home => home.Kind)
            .ToDictionary(group => group.Key, group => group.ToDictionary(home => home.Name, home => HomeKey(home.Kind, home.Field)));

    private static string HomeKey(string kind, FieldInfo field) {
        var value = field.IsLiteral ? field.GetRawConstantValue()
            : ResolveRuntimeType(field.DeclaringType!).GetField(field.Name, HomeFields)!.GetValue(null);
        return NativeHomeAttribute.Key(kind, value);
    }

    private static Type ResolveRuntimeType(Type metadataType) {
        var assembly = Assembly.Load(metadataType.Assembly.GetName());
        return assembly.GetType(metadataType.FullName!, throwOnError: true)!;
    }

    private static IEnumerable<string> FindRevitReferenceAssemblies() {
        var packageRoot = Environment.GetEnvironmentVariable("NUGET_PACKAGES")
                          ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".nuget", "packages");
        // Ribbon and WebView base types are compile-time references supplied by Revit at runtime.
        foreach (var (package, versionPattern, assetPath) in new[] {
                     ("nice3point.revit.api.revitapi", "2025.*", "ref/net8.0-windows7.0"),
                     ("nice3point.revit.api.revitapiui", "2025.*", "ref/net8.0-windows7.0"),
                     ("nice3point.revit.api.adwindows", "2025.*", "ref/net8.0-windows7.0"),
                     ("microsoft.web.webview2", "*", "lib/netcoreapp3.0")
                 }) {
            var root = Path.Combine(packageRoot, package);
            if (!Directory.Exists(root))
                continue;
            foreach (var path in Directory.EnumerateDirectories(root, versionPattern)
                         .Select(version => Path.Combine(version, assetPath))
                         .Where(Directory.Exists)
                         .SelectMany(assets => Directory.EnumerateFiles(assets, "*.dll")))
                yield return path;
        }
    }
}
