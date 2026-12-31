using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Revit.Scripting.References;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Execution;
using System.Diagnostics;
using System.Reflection;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class StatementScriptTests {
    [TestCase("uiapp", "UIApplication", ".Application.VersionNumber")]
    [TestCase("__revit__", "UIApplication", ".ActiveUIDocument")]
    [TestCase("document", "Document", ".Title")]
    [TestCase("uiDocument", "UIDocument", "")]
    public void Unknown_objects_offer_the_host_property_that_compiles(string habit, string type, string use) {
        var script = $"WriteLine({habit}{use});";
        var error = Compile(script).Diagnostics.Single(d => d.Code == "CS0103");
        TestContext.WriteLine(error.Message);
        var replacement = System.Text.RegularExpressions.Regex.Match(error.Message, $@"\b{type}\?? (\w+)").Groups[1].Value;
        Assert.That(replacement, Is.Not.Empty, error.Message);
        var repaired = Compile(script.Replace(habit, replacement));
        Assert.That(repaired.Success, Is.True, ShippedPods.Diagnostics(repaired.Diagnostics));
    }

    [TestCase("class Helper { object Read() => uiapp; } WriteLine(1);")]
    [TestCase("static object Read() => uiapp; WriteLine(Read());")]
    public void Unrelated_helpers_do_not_offer_instance_properties(string script) {
        var error = Compile(script)
            .Diagnostics.Single(d => d.Code == "CS0103");
        Assert.That(error.Message, Does.Not.Contain("Script objects"));
    }

    [Test]
    public void The_missing_system_member_lists_only_types_that_supply_it() {
        const string script = "MEPSystem system = null; WriteLine(system?.SystemType);";
        var error = Compile(script).Diagnostics.Single(d => d.Severity == ScriptDiagnosticSeverity.Error);
        var types = System.Text.RegularExpressions.Regex.Matches(error.Message, @"(\w+)\.SystemType\b")
            .Select(m => m.Groups[1].Value).ToArray();
        Assert.That(types, Is.EquivalentTo(new[] { "ElectricalSystem", "MechanicalSystem", "PipingSystem" }), error.Message);
        foreach (var type in types) {
            var repaired = Compile(script.Replace("system?.", $"(system as {type})?."));
            Assert.That(repaired.Success, Is.True, ShippedPods.Diagnostics(repaired.Diagnostics));
        }
    }

    [TestCase("Id")]
    [TestCase("Pinned")]
    public void Generic_receivers_do_not_invent_members(string member) {
        var script = $"void Read<TSource>(TSource item) {{ WriteLine(item.{member}); }}";
        var error = Compile(script).Diagnostics.Single(d => d.Code == "CS1061");
        Assert.That(error.Message, Does.Not.Contain("\n"));
    }

    [Test]
    public void A_close_receiver_member_can_be_used_directly() {
        const string script = "WriteLine(doc.ActiveVie);";
        var error = Compile(script).Diagnostics.Single(d => d.Code == "CS1061");
        var replacement = System.Text.RegularExpressions.Regex.Match(error.Message, @"Document\.(\w+)").Groups[1].Value;
        Assert.That(Compile(script.Replace("ActiveVie", replacement)).Success, Is.True, error.Message);
        Assert.That(Compile("WriteLine(doc.ZzzUnknown);").Diagnostics.Single(d => d.Code == "CS1061").Message, Does.Not.Contain("\n"));
    }

    [TestCase("Result(typeof(CultureInfo));")]
    [TestCase("Result(CultureInfo.InvariantCulture);")]
    [TestCase("Result(typeof(ConcurrentDictionary<string, int>));")]
    public void The_suggested_import_compiles_the_original_script(string script) {
        var error = Compile(script).Diagnostics.Single(d => d.Severity == ScriptDiagnosticSeverity.Error);
        var import = System.Text.RegularExpressions.Regex.Match(error.Message, @"using [\w.]+;").Value;
        var repaired = Compile(import + "\n" + script);
        Assert.That(repaired.Success, Is.True, error.Message + "\n" + ShippedPods.Diagnostics(repaired.Diagnostics));
    }

    public static IReadOnlyList<MetadataReference> RevitReferences { get; } =
        [.. File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "pod-compiler-references.txt"))
            .Where(path => path.Length > 0)
            .Append(Path.Combine(AppContext.BaseDirectory, "Pe.Space.dll"))
            .Select(path => MetadataReference.CreateFromFile(path))];

    private static readonly TestCaseData[] Ordinary = [
        Snippet("a helper record", """
            var rows = selection.Select(id => new Row(id.ToString(), 1)).ToList();
            Result(rows);
            record Row(string Name, int Count);
            """),
        Snippet("a helper class with an extension method", """
            WriteLine("a".Twice());
            static class Words { public static string Twice(this string word) => word + word; }
            """),
        Snippet("a helper type before the statements", """
            class Tally { public int Count; }
            var tally = new Tally();
            tally.Count++;
            WriteLine(tally.Count);
            """),
        Snippet("Revit groups", "Result(new FilteredElementCollector(doc).OfClass(typeof(Group)).Cast<Group>().Select(group => group.Name).ToList());"),
        Snippet("unambiguous domain defaults", "Result(new[] { typeof(Room), typeof(Opening), typeof(Trace), typeof(FamilyDocument), typeof(SpaceVerbs), typeof(PartitionVerbs), typeof(DuctPorts), typeof(MepSystemReads), typeof(RoomsEnvelope) });"),
        Snippet("a local type and alias override domain defaults", "using Room = Pe.Revit.Partition.Room;\nResult(new[] { typeof(Room), typeof(Verbs) }); class Verbs {}"),
        Snippet("regular expressions", "foreach (Match match in Regex.Matches(\"a1\", \"[0-9]\", RegexOptions.None)) WriteLine(match.Groups[0].Value);"),
        Snippet("the script's own Group type", "Result(new Group(\"a\", 1)); record Group(string Name, int Count);"),
        Snippet("an alias that already settled Group", "using Group = Autodesk.Revit.DB.Group;\nResult(typeof(Group).Name);"),
        Snippet("Json.NET", "WriteLine(JsonConvert.SerializeObject(new JObject { [\"a\"] = Input[\"a\"] }, Formatting.Indented));"),
        Snippet("System.Text.Json", "using System.Text.Json;\nWriteLine(JsonSerializer.Serialize(new { a = 1 }));"),
        Snippet("writing a number", "WriteLine(selection.Count);"),
        Snippet("writing an element id, nothing and a blank line", "WriteLine(selection.FirstOrDefault()); WriteLine(null); WriteLine();"),
        Snippet("writing with a format", "WriteLine(\"{0} of {1}\", 1, 2); WriteLine(\"{braces}\");"),
        Snippet("passing WriteLine on", "new List<string> { \"a\" }.ForEach(WriteLine);"),
        Snippet("returning a value directly", "return new { count = selection.Count };"),
        Snippet("returning from branches and lambdas", """
            int Double(int n) { return n * 2; }
            var total = new[] { 1, 2 }.Select(n => { return Double(n); }).Sum();
            if (total == 0) return 0;
            return total;
            """)
    ];

    [TestCaseSource(nameof(Ordinary))]
    public void An_ordinary_statement_script_compiles(string script) {
        var compiled = Compile(script);
        Assert.That(compiled.Success, Is.True, ShippedPods.Diagnostics(compiled.Diagnostics));
    }

    [TestCase("WriteLine(\"one\");\nWriteLine(\"two\");\nWriteLine(Missing);", 3, 11)]
    [TestCase("using System.Net;\n\nWriteLine(Missing);", 3, 11)]
    [TestCase("WriteLine(1);\n\nrecord Row(Missing Value);", 3, 12)]
    [TestCase("record Row(int Value);\n// note\nWriteLine(Missing);", 3, 11)]
    [TestCase("WriteLine(1);\nif (true) {\nWriteLine(2);", 3, 3)]
    [TestCase("var a = 1;\nvar b = 2;\nreturn Missing;", 3, 8)]
    [TestCase("if (false) return 1; WriteLine(Missing);", 1, 32)]
    [TestCase("return new {\n  a = 1,\n  b = Missing\n};", 3, 7)]
    public void A_compile_error_names_the_line_and_column_that_were_written(string script, int line, int column) {
        var errors = Compile(script).Diagnostics.Where(diagnostic => diagnostic.Severity == ScriptDiagnosticSeverity.Error).ToList();
        Assert.That(errors, Is.Not.Empty);
        Assert.That(errors.Select(error => error.Message), Has.All.StartsWith($"Snippet.cs({line},{column}): error CS"));
    }

    [Test]
    public void A_multi_line_string_keeps_the_text_that_was_written() {
        var wrapped = new ScriptEntryPointResolver("PeScriptContainer").WrapStatementBody("var text = @\"a\nb\";\nWriteLine(text);");
        Assert.That(CSharpSyntaxTree.ParseText(wrapped).GetRoot().DescendantTokens().Single(token => token.IsKind(SyntaxKind.StringLiteralToken)).ValueText,
            Is.EqualTo("a\nb"));
    }

    [Test]
    public void The_generated_project_carries_the_same_usings_as_a_run() {
        var project = new ScriptProjectGenerator(new CsProjReader()).GenerateMachineProps("net8.0-windows", "/nowhere/Pe.Revit.Scripting.dll");
        var usings = new CsProjReader().Read(project, Path.GetTempPath()).Usings;
        Assert.That(usings, Is.EquivalentTo(ScriptFileTemplates.DefaultUsings));
        var compiled = new ScriptCompilationService([]).Compile(Wrap("WriteLine(typeof(Group).Name);"), RevitReferences, usings);
        Assert.That(compiled.Success, Is.True, ShippedPods.Diagnostics(compiled.Diagnostics));
    }

    [Test]
    public void The_default_usings_leave_no_public_type_name_ambiguous() {
        var compilation = CSharpCompilation.Create("names", references: RevitReferences);
        var aliases = ScriptFileTemplates.DefaultUsings.Where(name => name.Contains('=')).Select(name => name.Split('=')[0].Trim()).ToList();
        var clashes = ScriptFileTemplates.DefaultUsings.Where(name => !name.Contains('='))
            .Select(name => name.Split('.').Aggregate((INamespaceSymbol?)compilation.GlobalNamespace,
                (parent, part) => parent?.GetNamespaceMembers().FirstOrDefault(child => child.Name == part)))
            .SelectMany(found => found?.GetTypeMembers().Where(type => type.DeclaredAccessibility == Accessibility.Public) ?? [])
            .GroupBy(type => (type.Name, type.Arity))
            .Where(group => group.Select(type => type.ContainingNamespace.ToDisplayString()).Distinct().Count() > 1)
            .Select(group => $"{group.Key.Name}: {string.Join(", ", group.Select(type => type.ContainingNamespace.ToDisplayString()).Distinct())}")
            .Where(clash => !aliases.Contains(clash.Split(':')[0])).ToList();
        Assert.That(clashes, Is.Empty);
    }

    [Test]
    public void Returning_a_value_sets_result_while_preserving_helpers_line_numbers_and_cancellation() {
        (object? Value, int FinallyRuns) Run(string body, CancellationToken token = default, Action? onStep = null) {
            const string hostBase = """
                public abstract class ReturnContainer {
                    public object? Value { get; private set; }
                    public int FinallyRuns { get; set; }
                    public System.Action? OnStep { get; set; }
                    protected void Result(object? value) => this.Value = value;
                    public abstract void Execute();
                }
                """;
            var wrapped = new ScriptEntryPointResolver("ReturnContainer").WrapStatementBody(body);
            var refs = new[] {
                MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
                MetadataReference.CreateFromFile(typeof(Enumerable).Assembly.Location),
                MetadataReference.CreateFromFile(Assembly.Load("System.Runtime").Location),
            };
            var compiled = new ScriptCompilationService(["System", "System.Linq"]).Compile(
                new([new ScriptSourceFile("Host.cs", hostBase), new ScriptSourceFile("Snippet.cs", wrapped)], "Snippet.cs"),
                refs, []);
            Assert.That(compiled.Success, Is.True, ShippedPods.Diagnostics(compiled.Diagnostics));
            var asm = Assembly.Load(compiled.AssemblyBytes!);
            ScriptCompilationService.BindCancellation(asm, token);
            var instance = Activator.CreateInstance(asm.GetType("InlineScript")!)!;
            instance.GetType().GetProperty("OnStep")!.SetValue(instance, onStep);
            instance.GetType().GetMethod("Execute")!.Invoke(instance, null);
            return (
                instance.GetType().GetProperty("Value")!.GetValue(instance),
                (int)instance.GetType().GetProperty("FinallyRuns")!.GetValue(instance)!
            );
        }

        Assert.That(Run("return 42;").Value, Is.EqualTo(42));
        Assert.That(Run("var Result = 7;\nreturn Result;").Value, Is.EqualTo(7));
        Assert.That(Run("int Double(int n) { return n * 2; }\nreturn new[] { 1, 2 }.Select(n => { return Double(n); }).Sum();").Value, Is.EqualTo(6));
        Assert.That(Run("Result(99);\nif (true) return;\nResult(0);").Value, Is.EqualTo(99));
        var withFinally = Run("try {\n  return 11;\n} finally {\n  FinallyRuns++;\n}");
        Assert.That(withFinally.Value, Is.EqualTo(11));
        Assert.That(withFinally.FinallyRuns, Is.EqualTo(1));

        var threw = Assert.Throws<TargetInvocationException>(() => Run("var a = 1;\nint Boom() => throw new System.InvalidOperationException(\"boom\");\nreturn Boom();"));
        var frames = new StackTrace(threw!.InnerException!, true).GetFrames();
        Assert.That(frames.Select(f => f.GetFileLineNumber()), Has.Member(3));

        using var cts = new CancellationTokenSource();
        var calls = 0;
        var cancelled = Assert.Throws<TargetInvocationException>(() =>
            Run("for (int i = 0; i < 10; i++) { OnStep?.Invoke(); }\nreturn 42;", cts.Token, () => { calls++; cts.Cancel(); }));
        Assert.That(cancelled!.InnerException, Is.InstanceOf<OperationCanceledException>());
        Assert.That(calls, Is.EqualTo(1));

        var containerError = new ScriptCompilationService(ScriptFileTemplates.DefaultUsings).Compile(
            new([new ScriptSourceFile("Full.cs", "public sealed class Full : Pe.Revit.Scripting.Context.PeScriptContainer { public override void Execute() { return 42; } }")], "Full.cs"),
            RevitReferences, []).Diagnostics.Single(d => d.Code == "CS0127");
        Assert.That(containerError.Message, Does.Contain("Result(object? value)"));
    }

    private static TestCaseData Snippet(string name, string script) => new TestCaseData(script).SetArgDisplayNames(name);

    private static ScriptSourceSet Wrap(string script) =>
        new([new ScriptSourceFile("Snippet.cs", new ScriptEntryPointResolver("PeScriptContainer").WrapStatementBody(script))], "Snippet.cs");

    private static ScriptCompilationResult Compile(string script) =>
        new ScriptCompilationService(ScriptFileTemplates.DefaultUsings).Compile(Wrap(script), RevitReferences, []);
}
