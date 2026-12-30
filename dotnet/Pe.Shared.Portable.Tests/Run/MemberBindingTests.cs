using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Pe.Shared.HostContracts.Run;
using System.Reflection;

namespace Pe.Shared.Portable.Tests;

[TestFixture]
public sealed class MemberBindingTests {
    public sealed record Ask;
    private sealed class Mixed {
        public static string Shared(Ask request) => "static";
        public string Own(Ask request) => "instance";
    }

    [Test]
    public async Task Static_and_instance_members_run_on_the_bound_generation() {
        var registry = new CsMemberRegistry();
        var shared = registry.Add(Mixed.Shared);
        var own = registry.Add(new Mixed().Own);
        var dispatch = new CsMemberDispatcher(registry);
        Assert.That(await dispatch.InvokeAsync(shared.Descriptor.MemberId, null, null, null!), Is.EqualTo("static"));
        Assert.That(await dispatch.InvokeAsync(own.Descriptor.MemberId, null, null, null!), Is.EqualTo("instance"));
        Assert.Throws<InvalidOperationException>(() => registry.Add(new Mixed().Own));
    }

    [Test]
    public async Task Each_loaded_copy_of_an_assembly_reads_its_own_handlers_and_registers_none() {
        var root = Path.Combine(TestContext.CurrentContext.WorkDirectory, "member-copies");
        var generations = new List<CsMemberDispatcher>();
        foreach (var run in new[] { "old", "new" }) {
            var registry = new CsMemberRegistry();
            var copy = LoadCopy(Path.Combine(root, run), run);
            registry.RegisterMethod(copy.GetType("Members")!.GetMethod("Answer")!);
            generations.Add(new CsMemberDispatcher(registry));
        }
        Assert.That(await generations[0].InvokeAsync("cs:Members.Answer", null, null, null!), Is.EqualTo("old"));
        Assert.That(await generations[1].InvokeAsync("cs:Members.Answer", null, null, null!), Is.EqualTo("new"));
    }

    [Test]
    public async Task Internal_rehearsal_requires_the_host_operation() {
        var registry = new CsMemberRegistry();
        var id = registry.Add(Mixed.Shared, requiresVia: true).Descriptor.MemberId;
        var dispatch = new CsMemberDispatcher(registry);
        Assert.ThrowsAsync<Pe.Shared.HostContracts.Operations.BridgeOperationException>(() => dispatch.InvokeAsync(id, null, null, null!));
        Assert.That(await dispatch.InvokeAsync(id, null, null, null!, via: "rehearsal.run"), Is.EqualTo("static"));
    }

    private static Assembly LoadCopy(string folder, string answer) {
        var source = $$"""
            public sealed record Ask;
            public static class Members {
                public static string Answer(Ask request) => "{{answer}}";
            }
            """;
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!).Split(Path.PathSeparator)
            .Select(path => MetadataReference.CreateFromFile(path));
        var file = Path.Combine(Directory.CreateDirectory(folder).FullName, "MemberCopies.dll");
        var emitted = CSharpCompilation.Create("MemberCopies", [CSharpSyntaxTree.ParseText(source)], references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)).Emit(file);
        Assert.That(emitted.Success, Is.True, string.Join('\n', emitted.Diagnostics));
        return Assembly.LoadFile(file);
    }
}
