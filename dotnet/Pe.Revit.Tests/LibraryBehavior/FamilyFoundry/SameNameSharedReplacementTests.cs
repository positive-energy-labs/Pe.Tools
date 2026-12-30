using Pe.Revit.Extensions.FamManager;
using Pe.Revit.FamilyFoundry;
using Pe.Revit.FamilyFoundry.Apply;
using Pe.Revit.FamilyFoundry.Reconcile;
using Newtonsoft.Json.Linq;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class SameNameSharedReplacementTests {
    private static readonly string[] Replaced = ["Depth", "Height", "Show", "Count"];
    private UIApplication _ui = null!;

    [OneTimeSetUp]
    public void SetUp(UIApplication ui) => this._ui = ui;

    private Document Build(bool lookup = false, bool array = true) {
        var json = JObject.Parse("""
            { "family": { "name": "Same-name shared replacement", "category": "GenericModels", "template": "Generic Model", "placement": "OneLevelBased" },
              "parameters": {
                "Depth": { "dataType": "Length" }, "Show": { "dataType": "YesNo" },
                "Height": { "dataType": "Length", "formula": "Depth * 2" }, "Half Depth": { "dataType": "Length", "formula": "Depth / 2" },
                "Count": { "dataType": "Integer" } },
              "types": { "A": { "Depth": "1ft", "Show": "Yes", "Count": "2" }, "B": { "Depth": "2ft", "Show": "No", "Count": "3" } },
              "datums": { "Ref. Level": { "normal": "Z", "isLevel": true }, "Center (Left/Right)": { "normal": "X" }, "Center (Front/Back)": { "normal": "Y" } },
              "refPlanes": { "left": { "normal": "PlusX", "at": "-1ft" }, "right": { "normal": "PlusX", "at": "1ft" }, "back": { "normal": "PlusY", "at": "1ft" },
                             "front": { "normal": "PlusY", "at": "-1ft" } },
              "dimensions": { "depth": { "between": ["Center (Front/Back)", "back"], "label": "Depth", "view": "RefLevel" } },
              "details": { "Outline": { "view": "RefLevel", "curves": [{ "curves": [{"kind":"Line","on":"left"},{"kind":"Line","on":"back"},{"kind":"Line","on":"right"},{"kind":"Line","on":"front"}] }], "visible": "param:Show" } },
              "nested": { "vane": { "family": "vane", "type": "type one", "host": "Ref. Level",
                "align": [ { "instance": "Center (Left/Right)", "to": "Center (Left/Right)" }, { "instance": "Center (Front/Back)", "to": "Center (Front/Back)" } ],
                "associate": { "_vane length": "param:Depth" } } },
              "arrays": { "vanes": { "member": "vane", "direction": "PlusY", "label": "param:Count", "moveTo": "Last", "spacingPlane": "back" } } }
            """);
        if (!array) json.Remove("arrays");
        if (lookup) {
            var parameters = (JObject)json["parameters"]!;
            parameters["Looked Up"] = new JObject { ["dataType"] = "Number", ["formula"] = "size_lookup(LookupTableName, \"Out\", 0, Depth)" };
            parameters["LookupTableName"] = new JObject { ["dataType"] = "Text", ["value"] = "Depths" };
            json["lookupTables"] = new JObject { ["Depths"] = new JObject {
                ["csv"] = ",Key##length##feet,Out##number##general\r\nr1,1.000000,10.000000\r\nr2,2.000000,20.000000\r\n" } };
        }
        var parsed = FamilyModelJson.Parse(json.ToString());
        Assert.That(parsed.Diagnostics, Is.Empty, string.Join("; ", parsed.Diagnostics.Select(d => $"{d.Path} {d.Code}: {d.Message}")));
        var modelDirectory = Path.GetDirectoryName(RevitFamilyFixtureHarness.GetFamilyModelFixturePath("vane.json"));
        return FamilyModelBuild.Build(this._ui.Application, parsed.Value!, modelDirectory: modelDirectory).Document;
    }

    private static JObject Shared(ForgeTypeId spec) => new() {
        ["shared"] = true, ["sharedGuid"] = Guid.NewGuid().ToString(), ["sharedSpecId"] = spec.TypeId
    };

    private static FamilyPatch Hop(int hop) => new() { Patch = new JObject { ["parameters"] = hop == 3
        ? new JObject(Replaced.Select(name => new JProperty(name, new JObject { ["shared"] = false, ["dataType"] = name switch { "Show" => "YesNo", "Count" => "Integer", _ => "Length" } })))
        : new JObject { ["Depth"] = Shared(SpecTypeId.Length), ["Height"] = Shared(SpecTypeId.Length), ["Show"] = Shared(SpecTypeId.Boolean.YesNo),
            ["Count"] = Shared(SpecTypeId.Int.Integer) } } };

    private static JObject Observe(Document document) {
        var fm = document.FamilyManager;
        double? Real(FamilyType type, string name) => fm.FindParameter(name) is { } p ? type.AsDouble(p) : null;
        int? Integer(FamilyType type, string name) => fm.FindParameter(name) is { } p ? type.AsInteger(p) : null;
        string Associated(Parameter? slot, string missing) => slot is null ? missing : fm.GetAssociatedFamilyParameter(slot)?.Definition.Name ?? "<none>";
        var cells = new JObject();
        foreach (var type in fm.Types.Cast<FamilyType>().OrderBy(type => type.Name, StringComparer.Ordinal))
            cells[type.Name] = new JObject {
                ["Depth"] = Real(type, "Depth"), ["Height"] = Real(type, "Height"), ["Half Depth"] = Real(type, "Half Depth"),
                ["Show"] = Integer(type, "Show"), ["Count"] = Integer(type, "Count"), ["Looked Up"] = Real(type, "Looked Up")
            };
        return new JObject {
            ["cells"] = cells,
            ["formulas"] = new JObject { ["Height"] = fm.FindParameter("Height")?.Formula, ["Half Depth"] = fm.FindParameter("Half Depth")?.Formula,
                ["Looked Up"] = fm.FindParameter("Looked Up")?.Formula },
            ["labels"] = new JArray(AuthoredDepthDimensions(document).Select(dimension => dimension.FamilyLabel?.Definition.Name ?? "<none>")),
            ["visibility"] = new JArray(new FilteredElementCollector(document).OfClass(typeof(CurveElement)).OfType<SymbolicCurve>()
                .Select(curve => Associated(curve.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM), "<no IS_VISIBLE_PARAM>"))
                .OrderBy(name => name, StringComparer.Ordinal)),
            ["arrays"] = new JArray(new FilteredElementCollector(document).WhereElementIsNotElementType().OfType<LinearArray>()
                .Select(array => array.Label?.Definition.Name ?? "<none>").OrderBy(name => name, StringComparer.Ordinal)),
            ["nested"] = new JArray(new FilteredElementCollector(document).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
                .Where(instance => instance.Symbol.Family.Name == "vane")
                .Select(instance => Associated(instance.LookupParameter("_vane length"), "<no _vane length>"))
                .OrderBy(name => name, StringComparer.Ordinal))
        };
    }

    private static readonly string[] DepthPlanes = ["Center (Front/Back)", "back"];

    private static List<Dimension> AuthoredDepthDimensions(Document document) =>
        new FilteredElementCollector(document).OfClass(typeof(Dimension)).Cast<Dimension>()
            .Where(dimension => dimension is not SpotDimension && dimension.Category?.Id.Value() != (long)BuiltInCategory.OST_Constraints)
            .Where(dimension => dimension.References.Cast<Reference>()
                .Select(reference => (document.GetElement(reference.ElementId) as ReferencePlane)?.Name)
                .OrderBy(name => name, StringComparer.Ordinal).SequenceEqual(DepthPlanes.OrderBy(name => name, StringComparer.Ordinal)))
            .ToList();

    private static JToken Section(FamilyModel model, Func<FamilyModel, object> section) =>
        JToken.Parse(Newtonsoft.Json.JsonConvert.SerializeObject(section(model), FamilyModelJson.Settings));

    [TestCase(1, TestName = "Family_to_shared_keeps_values_formulas_and_associations")]
    [TestCase(2, TestName = "Shared_to_other_guid_keeps_values_formulas_and_associations")]
    [TestCase(3, TestName = "Shared_to_family_keeps_values_formulas_and_associations")]
    public void Same_name_identity_change_preserves_original(int finalHop) {
        Document? document = null;
        try {
            document = this.Build(array: false);
            var original = Observe(document);
            Assert.That(original["labels"]!.Values<string>(), Is.EqualTo(new[] { "Depth" }), "fixture: Depth labels the driving dimension");
            Assert.That(original["visibility"]!.Values<string>(), Is.EqualTo(new[] { "Show", "Show", "Show", "Show" }), "fixture: Show drives every outline curve");
            Assert.That(original["cells"]!["A"]!["Height"]!.Value<double>(), Is.EqualTo(2d), "fixture: Height reads its formula");
            Assert.That(original["arrays"]!.Values<string>(), Is.Empty, "fixture: no array");
            Assert.That(original["nested"]!.Values<string>(), Is.EqualTo(new[] { "Depth" }), "fixture: the vane associates _vane length to Depth");
            Hops(document, original, finalHop);
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    [Test]
    public void Family_to_shared_keeps_array_label_and_arrayed_associations() {
        Document? document = null;
        try {
            document = this.Build();
            var original = Observe(document);
            Assert.That(original["arrays"]!.Values<string>(), Is.EqualTo(new[] { "Count" }), "fixture: Count labels the vane array");
            Assert.That(original["nested"]!.Values<string>().ToList(), Has.Count.GreaterThan(1).And.All.EqualTo("Depth"), "fixture: every arrayed vane associates _vane length to Depth");
            Hops(document, original, 1);
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    [TestCase(2, TestName = "Shared_to_other_guid_through_array_is_refused_by_preview_and_apply")]
    [TestCase(3, TestName = "Shared_to_family_through_array_is_refused_by_preview_and_apply")]
    public void Shared_identity_change_through_array_is_refused(int hop) {
        Document? document = null;
        try {
            document = this.Build();
            Hops(document, Observe(document), 1);
            var shared = Observe(document);
            var patch = Hop(hop);
            Func<Document, FamilySharedParameterSource> source = d => new(d, []);
            var preview = document.PreviewFamily(patch, sharedSource: source);
            Assert.That(preview.Diagnostics.Select(d => d.Code), Is.All.EqualTo(FamilyModelDiagnosticCodes.IdentityChangeThroughGroup));
            Assert.That(preview.Diagnostics.Select(d => d.Path.Split('.')[2]), Is.EquivalentTo(new[] { "Depth", "Count" }),
                "Depth drives the arrayed vanes' _vane length; Count labels the array");
            var apply = new ReconcileFamily(patch, sharedSource: source);
            Exception? refusal;
            using (var processor = new OperationProcessor(document)) {
                var (contexts, _) = processor.ProcessQueue(new OperationQueue().Add(apply));
                (_, refusal) = contexts.Single().OperationLogs;
            }
            Assert.That(refusal, Is.Not.Null);
            foreach (var diagnostic in preview.Diagnostics)
                Assert.That(refusal!.ToString(), Does.Contain($"{diagnostic.Code}: {diagnostic.Message}"), refusal.ToString());
            Assert.That(apply.LastReceipt, Is.Null);
            Assert.That(Observe(document).ToString(), Is.EqualTo(shared.ToString()), "a refused identity change leaves the family untouched");
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    [TestCase(1, TestName = "Family_to_shared_keeps_lookup_reference")]
    [TestCase(2, TestName = "Shared_to_other_guid_keeps_lookup_reference")]
    [TestCase(3, TestName = "Shared_to_family_keeps_lookup_reference")]
    public void Same_name_identity_change_preserves_lookup_reference(int finalHop) {
        Document? document = null;
        try {
            document = this.Build(lookup: true, array: false);
            var original = Observe(document);
            Assert.That((original["cells"]!["A"]!["Looked Up"]!.Value<double>(), original["cells"]!["B"]!["Looked Up"]!.Value<double>()), Is.EqualTo((10d, 20d)),
                "fixture: Looked Up reads the table keyed on Depth");
            Hops(document, original, finalHop);
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    [TestCase("2.0.0")]
    [TestCase("2.0.1")]
    public void Spec_version_alone_is_no_difference(string version) {
        Document? document = null;
        try {
            document = this.Build(array: false);
            var depth = Shared(SpecTypeId.Length);
            depth["sharedSpecId"] = $"{SpecTypeId.Length.TypeId.Split('-')[0]}-{version}";
            var patch = new FamilyPatch { Patch = new JObject { ["parameters"] = new JObject { ["Depth"] = depth } } };
            Func<Document, FamilySharedParameterSource> source = d => new(d, []);
            var apply = new ReconcileFamily(patch, expectedPlanHash: document.PreviewFamily(patch, sharedSource: source).PlanHash, sharedSource: source);
            using var processor = new OperationProcessor(document);
            var (_, error) = processor.ProcessQueue(new OperationQueue().Add(apply)).contexts.Single().OperationLogs;
            Assert.That(error, Is.Null, error?.ToString());
            Assert.That(apply.LastReceipt?.Converged, Is.True);
            Assert.That(document.FamilyManager.FindParameter("Depth")!.GUID.ToString(), Is.EqualTo((string?)depth["sharedGuid"]));
            Assert.That(document.PreviewFamily(patch, sharedSource: source).Changes, Is.Empty, "the same patch plans nothing more");
        } finally { RevitFamilyFixtureHarness.CloseDocument(document); }
    }

    private static void Hops(Document document, JObject original, int finalHop) {
        using var processor = new OperationProcessor(document);
        Func<Document, FamilySharedParameterSource> source = d => new(d, []);
        for (var hop = 1; hop <= finalHop; hop++) {
            var patch = Hop(hop);
            var before = document.CaptureFamilyModel();
            var preview = document.PreviewFamily(patch, sharedSource: source);
            Assert.That(preview.Diagnostics, Is.Empty, $"hop {hop} preview");
            Assert.That(preview.Changes.Where(change => change.Section is "types.cell" or "dimensions" or "details" or "arrays" or "nested" or "lookupTables" ||
                change.Section == "parameters" && change.Key is "Half Depth" or "Looked Up"), Is.Empty, $"hop {hop} preview claims a non-identity change");
            var apply = new ReconcileFamily(patch, expectedPlanHash: preview.PlanHash, sharedSource: source);
            var (contexts, _) = processor.ProcessQueue(new OperationQueue().Add(apply));
            var (_, error) = contexts.Single().OperationLogs;
            var observed = Observe(document);
            var lost = !JToken.DeepEquals(original, observed);
            Assert.That(apply.LastReceipt?.Converged == true && lost, Is.False,
                $"hop {hop}: receipt converged while native state changed.\noriginal: {original}\nobserved: {observed}");
            Assert.That(error, Is.Null, $"hop {hop}: {error}");
            Assert.That(apply.LastReceipt?.Converged, Is.True, $"hop {hop}");
            Assert.That(apply.LastReceipt!.PlanHash, Is.EqualTo(preview.PlanHash), $"hop {hop}");
            Assert.That(observed.ToString(), Is.EqualTo(original.ToString()), $"hop {hop}: native values, formulas or associations changed");
            var fm = document.FamilyManager;
            foreach (var name in Replaced) {
                var parameter = fm.FindParameter(name) ?? throw new AssertionException($"hop {hop}: '{name}' is gone");
                var wanted = (string?)patch.Patch["parameters"]![name]!["sharedGuid"];
                Assert.That(parameter.IsShared ? parameter.GUID.ToString() : null, Is.EqualTo(wanted), $"hop {hop}: '{name}' identity");
            }
            Assert.That(fm.Parameters.Cast<FamilyParameter>().Select(p => p.Definition.Name), Has.None.StartsWith("FF_Transfer_"), $"hop {hop}");
            var after = document.CaptureFamilyModel();
            foreach (var (name, section) in new (string, Func<FamilyModel, object>)[] {
                         ("types", m => m.Types), ("dimensions", m => m.Dimensions), ("details", m => m.Details),
                         ("arrays", m => m.Arrays), ("nested", m => m.Nested), ("lookupTables", m => m.LookupTables),
                         ("formulas", m => m.Parameters.ToDictionary(p => p.Key, p => p.Value.Formula)) })
                Assert.That(JToken.DeepEquals(Section(after, section), Section(before, section)), Is.True,
                    $"hop {hop}: captured {name} differ from the preview baseline\nbefore: {Section(before, section)}\nafter: {Section(after, section)}");
            var repeated = new ReconcileFamily(patch, sharedSource: source);
            _ = processor.ProcessQueue(new OperationQueue().Add(repeated));
            Assert.That(repeated.LastReceipt?.Converged, Is.True, $"hop {hop} reapply");
            Assert.That(repeated.LastPlan!.Changes, Is.Empty, $"hop {hop} reapply");
        }
    }
}
