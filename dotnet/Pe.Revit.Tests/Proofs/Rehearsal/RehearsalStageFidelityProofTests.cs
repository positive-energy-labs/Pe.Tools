using Autodesk.Revit.DB.Mechanical;
using Newtonsoft.Json.Linq;
using System.IO;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J1 Arm 1 · stage fidelity. The same change runs on three byte-identical copies: (A) open SubTransaction +
///     <c>doc.Regenerate()</c> then rolled back, (B) inner Transaction committed inside a TransactionGroup that rolls
///     back, (C) a real committed build. Stage C is the comparison: every field A or B reads differently is listed as
///     unsettled for that method. Nothing is asserted about which stage is right; the assertions are only that A and B
///     leave their copy exactly as it was and that every copy started from the same bytes.
///     Evidence: <c>arm-1a-placement.json</c>, <c>arm-1b-synthetic.json</c> (judged by tools/rehearse_probe.py check).
/// </summary>
[TestFixture]
public sealed class RehearsalStageFidelityProofTests {
    private static readonly string[] Stages = ["A", "B", "C"];

    /// <summary>Arm 1A: Placement conversion (DuctPlacer.Commit) of one solved draft with a terminal, a duct
    /// schedule and a MechanicalSystem holding the terminal. The draft is solved after each copy opens (DraftIdentity
    /// binds the opening's key, so a draft solved in the seed would read stale in a copy), then saved.</summary>
    [Test]
    public void Placement_conversion_three_way(UIApplication ui) => Probe.Run("1a-placement", p => {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearse-1a");
        try {
            var seed = Path.Combine(root, "seed.rvt");
            p.Phase("model_open", () => {
                using var f = new PlacementFixture(ui, root);
                var terminal = f.Terminal();
                f.Edit(() => {
                    var port = f.Port(terminal);
                    var system = MechanicalSystem.Create(f.Doc, Rehearse.First<MechanicalSystemType>(f.Doc,
                        t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id, "PE Rehearsal SA");
                    var set = new ConnectorSet();
                    set.Insert(port);
                    system.Add(set);
                    Rehearse.DuctSchedule(f.Doc, "PE Rehearsal Ducts");
                });
                f.Doc.SaveAs(seed);
            });
            var copies = Rehearse.Copies(seed, Stages);
            var stages = new JObject();
            foreach (var stage in Stages) {
                var (path, sha) = copies[stage];
                using var f = p.Phase("model_open", () => new PlacementFixture(ui, root, path));
                var terminal = new FilteredElementCollector(f.Doc).OfCategory(BuiltInCategory.OST_DuctTerminal)
                    .WhereElementIsNotElementType().Single().Id.Value();
                p.Phase("setup_solve", () => f.Solve(f.Intent(terminals: [terminal])));
                f.Doc.Save();
                var before = Snapshot(p, f.Doc);
                var modifiedBefore = f.Doc.IsModified;
                string? report = null;
                var after = Rehearse.Stage(p, f.Doc, stage, () => report = f.Placer.Commit(), () => Snapshot(p, f.Doc));
                var restored = Snapshot(p, f.Doc);
                after["model_sha256"] = sha;
                after["placer_report"] = report;
                after["modified_before"] = modifiedBefore;
                after["is_modified_after"] = f.Doc.IsModified;
                after["restored_clean"] = stage == "C" ? null : Rehearse.Same(before, restored) && !f.Doc.IsModified;
                after["counters"] = after["inventory"]!["counters"]!.DeepClone();
                stages[stage] = after;
            }
            Finish(p, stages);
        } finally {
            Rehearse.Cleanup(Rehearse.Delete(root));
        }
    });

    /// <summary>
    ///     Arm 1B (synthetic): a fan whose one 444 cfm exhaust outlet discharges through a duct with an open end, the
    ///     shape of Chadds EX 1 (11620957:1; ducts LEDGER 2026-10-30). The change is a bespoke edit (the duct resized
    ///     8 → 10 in, standing in for a Pea script body: a script owns its own transactions and cannot be wrapped by a
    ///     stage) plus a cap on the open end. Each stage reads the system without DuctSnapshots' Try(...) and records
    ///     whether DuctSystemHarm.Of(before, after) fires there.
    /// </summary>
    [Test]
    public void Flowing_open_end_cap_and_bespoke_edit_three_way(UIApplication ui) => Probe.Run("1b-synthetic", p => {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearse-1b");
        try {
            var seed = Path.Combine(root, "seed.rvt");
            p.Phase("model_open", () => {
                using var f = new PlacementFixture(ui, root);
                var fan = Rehearse.FlowPort(ui, f.Doc, BuiltInCategory.OST_MechanicalEquipment, "RehearsalFan",
                    DuctSystemType.ExhaustAir, FlowDirectionType.Out, 444, new XYZ(0, 0, f.Z));
                f.Edit(() => {
                    var outlet = Rehearse.Hvac(fan).Single();
                    var type = Rehearse.First<DuctType>(f.Doc, t => t.Shape == ConnectorProfileType.Round
                        && t.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Caps) > 0);
                    var duct = Duct.Create(f.Doc, type.Id, f.Level.Id, outlet, outlet.Origin + XYZ.BasisZ * 4);
                    duct.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM).Set(8d / 12);
                    duct.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set("PE-REHEARSAL-OPEN");
                    f.Doc.Regenerate();
                    if (outlet.MEPSystem is null) {
                        var system = MechanicalSystem.Create(f.Doc, Rehearse.First<MechanicalSystemType>(f.Doc,
                            t => t.SystemClassification == MEPSystemClassification.ExhaustAir).Id, "PE Rehearsal EX");
                        var set = new ConnectorSet();
                        set.Insert(outlet);
                        system.Add(set);
                    }
                    Rehearse.DuctSchedule(f.Doc, "PE Rehearsal Ducts");
                });
                f.Doc.SaveAs(seed);
            });
            var copies = Rehearse.Copies(seed, Stages);
            var stages = new JObject();
            foreach (var stage in Stages) {
                var (path, sha) = copies[stage];
                using var f = p.Phase("model_open", () => new PlacementFixture(ui, root, path));
                var duct = new FilteredElementCollector(f.Doc).OfClass(typeof(Duct)).Cast<Duct>()
                    .Single(d => PlacementFixture.Mark(d) == "PE-REHEARSAL-OPEN");
                var open = Rehearse.Hvac(duct).Single(c => !c.IsConnected);
                var system = (MechanicalSystem)Rehearse.Hvac(duct).First(c => c.IsConnected).MEPSystem;
                var before = Snapshot(p, f.Doc);
                var systemBefore = Rehearse.System(p, system);
                var openAt = open.Origin;
                var after = Rehearse.Stage(p, f.Doc, stage, () => {
                    duct.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM).Set(10d / 12);
                    f.Doc.Regenerate();
                    Rehearse.Cap(f.Doc, Rehearse.Hvac(duct).Single(c => c.Origin.DistanceTo(openAt) < 1e-6));
                }, () => {
                    var snap = Snapshot(p, f.Doc);
                    snap["ex_system"] = f.Doc.GetElement(system.Id) is MechanicalSystem m
                        ? Rehearse.System(p, m) : new JObject { ["exception"] = "System.NullReferenceException: system element gone" };
                    return snap;
                });
                var restored = Snapshot(p, f.Doc);
                after["system_before"] = systemBefore;
                after["harm"] = after["ex_system"] is JObject now && !Probe.IsException(now)
                    ? Rehearse.Harm(systemBefore, now)
                    : new JObject { ["fired"] = null, ["reason"] = "system unreadable at this stage", ["inputs_complete"] = false };
                after["model_sha256"] = sha;
                after["is_modified_after"] = f.Doc.IsModified;
                after["restored_clean"] = stage == "C" ? null : Rehearse.Same(before, restored) && !f.Doc.IsModified;
                after["counters"] = after["inventory"]!["counters"]!.DeepClone();
                stages[stage] = after;
            }
            Finish(p, stages);
        } finally {
            Rehearse.Cleanup(Rehearse.Delete(root));
        }
    });

    /// <summary>Everything a stage can change that a reviewer would read: elements, connectors, schedule cells, systems.</summary>
    internal static JObject Snapshot(Probe p, Document doc) => new() {
        ["inventory"] = Rehearse.Inventory(p, doc),
        ["topology"] = Rehearse.Topology(p, doc),
        ["schedules"] = new JArray(new FilteredElementCollector(doc).OfClass(typeof(ViewSchedule)).Cast<ViewSchedule>()
            .Where(s => s.Name.StartsWith("PE Rehearsal", StringComparison.Ordinal))
            .Select(s => new JObject { ["key"] = s.Name, ["body"] = Rehearse.Schedule(p, s) })),
        ["systems"] = new JArray(new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
            .Select(m => {
                var dump = Rehearse.System(p, m);
                dump["key"] = m.Name;
                return dump;
            }))
    };

    private static void Finish(Probe p, JObject stages) {
        static JObject Comparable(JToken stage) {
            var copy = (JObject)stage.DeepClone();
            foreach (var noise in new[] { "transaction_statuses", "model_sha256", "restored_clean", "is_modified_after", "modified_before",
                         "placer_report", "system_before", "harm" })
                copy.Remove(noise);
            return copy;
        }
        p.Body["stages"] = stages;
        p.Body["parity"] = Rehearse.Parity(Comparable(stages["A"]!), Comparable(stages["B"]!), Comparable(stages["C"]!));
        p.Body["counters"] = stages["C"]!["counters"]!.DeepClone();
        p.Body["restored_clean"] = stages["A"]!["restored_clean"]!.Value<bool>() && stages["B"]!["restored_clean"]!.Value<bool>();
        var hashes = Stages.Select(s => stages[s]!["model_sha256"]!.Value<string>()).Distinct().ToList();
        Assert.Multiple(() => {
            Assert.That(hashes, Has.Count.EqualTo(1), "the three copies must start from the same bytes");
            Assert.That(stages["A"]!["restored_clean"]!.Value<bool>(), Is.True, "stage A left its copy changed or modified");
            Assert.That(stages["B"]!["restored_clean"]!.Value<bool>(), Is.True, "stage B left its copy changed or modified");
        });
    }
}
