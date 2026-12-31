using Microsoft.CodeAnalysis;
using Pe.Shared.Scripting.Execution;
using System.Diagnostics;
using System.Reflection;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ScriptCancellationTests {
    private static Action<Action> Compile(string body) {
        var source = "public class Script { public static void Run(System.Action stop) {\n" + body + "\n} }";
        var compiled = new ScriptCompilationService([]).Compile(new([new ScriptSourceFile("Probe.cs", source)], "Probe.cs"),
            [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)], []);
        Assert.That(compiled.Success, Is.True, string.Join("\n", compiled.Diagnostics.Select(d => d.Message)));
        return Assembly.Load(compiled.AssemblyBytes!).GetType("Script")!.GetMethod("Run")!.CreateDelegate<Action<Action>>();
    }

    [TestCase("for (int i = 0; i < 10; i++) stop();")]
    [TestCase("int i = 0; while (++i < 10) stop();")]
    [TestCase("int i = 0; do stop(); while (++i < 10);")]
    [TestCase("foreach (var value in new[] {1,2,3}) stop();")]
    [TestCase("void Local() => stop(); stop(); Local();")]
    [TestCase("System.Action lambda = () => stop(); stop(); lambda();")]
    [TestCase("System.Action lambda = delegate { stop(); }; stop(); lambda();")]
    public void Stop_interrupts_the_next_iteration_or_function_entry(string body) {
        var run = Compile(body);
        using var source = new CancellationTokenSource();
        ScriptCompilationService.BindCancellation(run.Method.Module.Assembly, source.Token);
        var calls = 0;
        var error = Assert.Throws<OperationCanceledException>(() => run(() => { calls++; source.Cancel(); }));
        Assert.That(error!.CancellationToken, Is.EqualTo(source.Token));
        Assert.That(calls, Is.EqualTo(1));
    }

    [Test]
    public void Runtime_line_and_token_are_local_to_the_compiled_script() {
        var first = Compile("stop();");
        var second = Compile("foreach (int i in new[] {1}) {\nthrow new System.Exception();\n}");
        ScriptCompilationService.BindCancellation(first.Method.Module.Assembly, new CancellationToken(true));
        ScriptCompilationService.BindCancellation(second.Method.Module.Assembly, CancellationToken.None);
        Assert.Throws<OperationCanceledException>(() => first(() => { }));
        var error = Assert.Throws<Exception>(() => second(() => { }));
        Assert.That(new StackTrace(error!, true).GetFrame(0)!.GetFileLineNumber(), Is.EqualTo(3));
    }
}
