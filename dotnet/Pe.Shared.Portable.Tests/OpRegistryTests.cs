using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Shared.HostContracts.Operations;
using System.Reflection;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class OpRegistryTests {
    private const string Key = "test.registry.twice";

    public sealed record Ask;

    private sealed class First {
        [Op(Key, OpSubject.None, OpTouches.Metadata, Does = "Answer first.", IsPublic = false)]
        private string Answer(Ask request) => "first";
    }

    private sealed class Second {
        [Op(Key, OpSubject.None, OpTouches.Metadata, Does = "Answer second.", IsPublic = false)]
        private string Answer(Ask request) => "second";
    }

    private sealed class Mixed {
        [Op("test.mixed.static", OpSubject.None, OpTouches.Metadata, Does = "Answer without the handler.", IsPublic = false)]
        private static string Shared(Ask request) => "static";

        [Op("test.mixed.instance", OpSubject.None, OpTouches.Metadata, Does = "Answer from the handler.", IsPublic = false)]
        private string Own(Ask request) => "instance";
    }

    [Test]
    public async Task A_handler_object_yields_and_runs_its_static_and_instance_operations() {
        var ops = OpRegistry.Read([], new Mixed());
        Assert.That(ops.Keys, Is.EquivalentTo(new[] { "test.mixed.static", "test.mixed.instance" }));
        foreach (var answer in new[] { "static", "instance" })
            Assert.That(await ops[$"test.mixed.{answer}"].ExecuteAsync("{}", null, null, CancellationToken.None), Is.EqualTo(answer));
    }

    [Test]
    public async Task Each_loaded_copy_of_an_assembly_reads_its_own_handlers_and_registers_none() {
        var root = Path.Combine(TestContext.CurrentContext.WorkDirectory, "op-copies");
        var registered = OpRegistry.All.ToArray();
        foreach (var run in new[] { "old", "new" }) {
            var op = OpRegistry.Read([LoadCopy(Path.Combine(root, run), run)])["test.copy.answer"];
            Assert.That(await op.ExecuteAsync("{}", null, null, CancellationToken.None), Is.EqualTo(run));
        }
        Assert.That(OpRegistry.All, Is.EqualTo(registered));
    }

    [Test]
    public void Two_handlers_for_one_key_are_refused_in_one_scan_and_against_the_registry() {
        var scan = Assert.Throws<InvalidOperationException>(() => OpRegistry.Bind(new First(), new Second()));
        Assert.That(scan!.Message, Does.Contain("in one scan").And.Contain("First.Answer").And.Contain("Second.Answer"));

        _ = OpRegistry.Bind(new First());
        var registry = Assert.Throws<InvalidOperationException>(() => OpRegistry.Bind(new Second()));
        Assert.That(registry!.Message, Does.Contain("already registered to").And.Contain("First.Answer").And.Contain("Second.Answer"));
    }

    private static Assembly LoadCopy(string folder, string answer) {
        var source = $$"""
            using Pe.Shared.HostContracts.Operations;
            public sealed record Ask;
            public static class Ops {
                [Op("test.copy.answer", OpSubject.None, OpTouches.Metadata, Does = "Answer with this copy.", IsPublic = false)]
                private static string Answer(Ask request) => "{{answer}}";
            }
            """;
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator)
            .Select(path => MetadataReference.CreateFromFile(path));
        var file = Path.Combine(Directory.CreateDirectory(folder).FullName, "OpCopies.dll");
        var emitted = CSharpCompilation.Create("OpCopies", [CSharpSyntaxTree.ParseText(source)], references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)).Emit(file);
        Assert.That(emitted.Success, Is.True, string.Join('\n', emitted.Diagnostics));
        return Assembly.LoadFile(file);
    }
}
