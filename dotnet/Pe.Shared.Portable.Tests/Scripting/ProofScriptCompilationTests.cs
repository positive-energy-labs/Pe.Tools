using Microsoft.CodeAnalysis;
using Pe.Revit.Scripting.Bootstrap;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Analysis;
using Pe.Shared.Scripting.Execution;
using System.Text.RegularExpressions;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class ProofScriptCompilationTests {
    private static readonly ScriptCompilationService Compiler = new(ScriptFileTemplates.DefaultUsings);
    private static readonly ScriptEntryPointResolver Resolver = new("PeScriptContainer");

    private static string RepoRoot() {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Pe.Tools.slnx"))) dir = dir.Parent;
        return dir?.FullName ?? throw new DirectoryNotFoundException("Could not find Pe.Tools.slnx");
    }

    private static (IReadOnlyList<MetadataReference> Refs, string RevitApiPath) Revit2026References() {
        var nugetRoot = Environment.GetEnvironmentVariable("NUGET_PACKAGES")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".nuget", "packages");
        string? Latest2026(string pkg, string dll) {
            var dir = Path.Combine(nugetRoot, pkg);
            return Directory.Exists(dir)
                ? Directory.EnumerateFiles(dir, dll, SearchOption.AllDirectories)
                    .Where(p => p.Contains("2026.") && p.Contains("net8.0"))
                    .OrderByDescending(p => p, StringComparer.Ordinal)
                    .FirstOrDefault()
                : null;
        }
        var api2026 = Latest2026("nice3point.revit.api.revitapi", "RevitAPI.dll");
        var ui2026 = Latest2026("nice3point.revit.api.revitapiui", "RevitAPIUI.dll");
        if (api2026 is null || ui2026 is null) return (StatementScriptTests.RevitReferences, "pod-compiler-references.txt");
        var baseRefs = StatementScriptTests.RevitReferences.OfType<PortableExecutableReference>()
            .Select(r => r.FilePath!)
            .Where(p => !Path.GetFileName(p).Equals("RevitAPI.dll", StringComparison.OrdinalIgnoreCase)
                     && !Path.GetFileName(p).Equals("RevitAPIUI.dll", StringComparison.OrdinalIgnoreCase))
            .Append(api2026)
            .Append(ui2026);
        return ([.. baseRefs.Distinct(StringComparer.OrdinalIgnoreCase).Select(p => MetadataReference.CreateFromFile(p))], api2026);
    }

    private static void AssertScriptCompiles(string name, string source, IReadOnlyList<MetadataReference> refs) {
        var normalized = Regex.IsMatch(source, @"\bclass\s+\w+\s*:\s*(?:[\w.]+\.)?PeScriptContainer\b")
            ? source
            : Resolver.WrapStatementBody(source);
        var result = Compiler.Compile(new([new ScriptSourceFile(name, normalized)], name), refs, []);
        var errors = result.Diagnostics.Where(d => d.Severity == ScriptDiagnosticSeverity.Error).ToList();
        Assert.That(result.Success, Is.True, $"{name} failed to compile:\n{ShippedPods.Diagnostics(result.Diagnostics)}");
        Assert.That(errors, Is.Empty, $"{name} reported errors:\n{ShippedPods.Diagnostics(errors)}");
    }

    [Test]
    public void Edit_loaded_family_skill_and_proof_scripts_compile_against_Revit_2026() {
        var root = RepoRoot();
        var (refs, apiPath) = Revit2026References();
        var skillPath = Path.Combine(root, "ts", "products", "families", "skills", "edit-loaded-families", "SKILL.md");
        var skillMatch = Regex.Match(File.ReadAllText(skillPath), @"```csharp\r?\n([\s\S]*?)\r?\n```");
        Assert.That(skillMatch.Success, Is.True, $"No csharp block in {skillPath}");
        var skillCode = skillMatch.Groups[1].Value;
        Assert.That(skillCode, Does.Contain("SpecTypeId.Length"));
        Assert.That(skillCode, Does.Contain("p.Formula"));
        AssertScriptCompiles("edit-loaded-families.SKILL.cs", skillCode, refs);

        var proofPath = Path.Combine(root, "ts", "tests", "proofs", "edit-loaded-family.proof.ts");
        var proofText = File.ReadAllText(proofPath);
        var familyName = Regex.Match(proofText, @"const FAMILY_NAME = ""([^""]+)"";").Groups[1].Value;
        var editMarker = Regex.Match(proofText, @"const EDIT_MARKER = ""([^""]+)"";").Groups[1].Value;
        Assert.That(familyName, Is.Not.Empty);
        Assert.That(skillCode, Does.Contain(editMarker));
        string[] injected = ["FORCE_REFUSAL_EDIT"];
        foreach (var inj in injected) {
            var m = Regex.Match(proofText, $@"const {inj} = `([\s\S]*?)`;");
            Assert.That(m.Success, Is.True, $"Missing {inj} in {proofPath}");
            AssertScriptCompiles($"{inj}.cs", skillCode.Replace(editMarker, m.Groups[1].Value.Trim()), refs);
        }
        string[] names = ["SEED_PROJECT_TYPE_VALUE", "READ_STATE", "READ_SYSTEMS", "VERIFY_FRESH_PROJECT", "POST_ONE_UNDO", "SAVE_CLEAN"];
        foreach (var name in names) {
            var match = Regex.Match(proofText, $@"const {name} = `([\s\S]*?)`;");
            Assert.That(match.Success, Is.True, $"Missing {name} in {proofPath}");
            var script = match.Groups[1].Value.Replace("${FAMILY_NAME}", familyName);
            AssertScriptCompiles($"{name}.cs", script, refs);
        }
        var compiledNames = injected.Concat(names).Select(n => n + ".cs");
        TestContext.WriteLine($"Compiled {1 + injected.Length + names.Length} W44 scripts cleanly against {apiPath}: edit-loaded-families.SKILL.cs, {string.Join(", ", compiledNames)}");
    }
}
