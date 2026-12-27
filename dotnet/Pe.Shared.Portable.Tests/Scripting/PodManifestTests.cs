using Microsoft.CodeAnalysis;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Scripting.Execution;
using System.Text;

namespace Pe.Shared.Portable.Tests.Scripting;

[TestFixture]
public sealed class PodManifestTests {
    private const string Script = "src/Census.cs";

    [TestCaseSource(typeof(ShippedPods), nameof(ShippedPods.All))]
    public void Every_script_of_a_shipped_pod_reaches_Revit(string pod) => Assert.Multiple(() => {
        var bundle = ShippedPods.Capture(pod);
        var scripts = ShippedPods.Entrypoints(pod);
        if (scripts.Count == 0) {
            bundle.Files.Add(new ScriptPodSourceFile(Script, ""));
            scripts = [Script];
        }
        foreach (var script in scripts)
            Assert.That(() => ScriptPodSourceNormalizer.Normalize(bundle, script).Manifest.Id, Is.EqualTo(ShippedPods.Id(pod)), script);
    });

    [TestCaseSource(typeof(ShippedPods), nameof(ShippedPods.All))]
    public void Every_script_of_a_shipped_pod_compiles_against_the_Revit_API(string pod) => ShippedPods.AssertCompiles(pod,
        [.. File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "pod-compiler-references.txt"))
            .Where(path => path.Length > 0)
            .Append(Path.Combine(AppContext.BaseDirectory, "Pe.Space.dll"))
            .Select(path => MetadataReference.CreateFromFile(path))]);

    [Test]
    public void Fields_Revit_does_not_read_never_stop_a_script() => Assert.That(() => Id("""
        {
          "schemaVersion": 2, "id": "counts", "name": "Counts", "version": "1.0.0", "description": "Counts things",
          "entrypoints": [
            { "sourcePath": "src/Census.cs", "name": "Census", "description": "Count", "icon": "assets/count.png", "notYetInvented": 1 }
          ],
          "for": { "title": "Tower", "probes": [{ "elementId": 1, "uniqueId": "a", "notYetInvented": 1 }], "notYetInvented": 1 },
          "cells": {
            "limit": { "home": "setting", "label": "Limit", "default": 3, "domain": { "kind": "number", "unit": "%" } },
            "chosen": { "home": "work", "per": "subject", "record": true, "label": "Chosen", "domain": { "kind": "number" } }
          },
          "readings": {
            "publishes": { "counts.total": { "fields": { "total": { "label": "Total", "unit": "%", "tolerance": 0.1 } } } },
            "consumes": ["other.total"]
          },
          "notYetInvented": { "nested": true }
        }
        """), Is.EqualTo("counts"));

    [TestCase("not json", "not valid JSON")]
    [TestCase("[]", "not valid JSON")]
    [TestCase("""{"schemaVersion":2,"id":"counts","id":"other"}""", "not valid JSON")]
    [TestCase("""{"schemaVersion":2,"id":"counts","for":{"title":"a","title":"b"}}""", "not valid JSON")]
    [TestCase("""{"id":"counts"}""", "schemaVersion")]
    [TestCase("""{"schemaVersion":1,"id":"counts"}""", "schemaVersion")]
    [TestCase("""{"schemaVersion":"2","id":"counts"}""", "schemaVersion")]
    [TestCase("""{"schemaVersion":2}""", "id")]
    [TestCase("""{"schemaVersion":2,"id":7}""", "id")]
    [TestCase("""{"schemaVersion":2,"id":" counts"}""", "id")]
    [TestCase("""{"schemaVersion":2,"id":"Counts"}""", "id")]
    [TestCase("""{"schemaVersion":2,"id":"product"}""", "id")]
    public void A_manifest_Revit_cannot_identify_is_refused(string json, string reason) =>
        Assert.That(() => Id(json), Refused(reason));

    [Test]
    public void A_manifest_that_is_not_utf8_is_refused() =>
        Assert.That(() => Id(Script, [("pod.json", [0xFF, 0xFE, 0x7B]), (Script, [])]), Refused("not valid UTF-8"));

    private static NUnit.Framework.Constraints.IResolveConstraint Refused(string reason) =>
        Throws.ArgumentException.With.Property(nameof(ArgumentException.ParamName)).EqualTo("pod-manifest")
            .And.Message.Contains(reason);

    private static string Id(string json) => Id(Script, [("pod.json", Encoding.UTF8.GetBytes(json)), (Script, [])]);

    private static string Id(string path, IEnumerable<(string Path, byte[] Bytes)> files) =>
        ScriptPodSourceNormalizer.Normalize(
            new ScriptPodSourceBundle([.. files.Select(file => new ScriptPodSourceFile(file.Path, Convert.ToBase64String(file.Bytes)))]),
            path).Manifest.Id;
}
