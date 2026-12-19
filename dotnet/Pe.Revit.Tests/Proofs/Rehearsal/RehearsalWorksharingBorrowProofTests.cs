using Autodesk.Revit.DB.Mechanical;
using Newtonsoft.Json.Linq;
using System.IO;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J1 Arm 2 · what an in-place rehearsal borrows. A private file central and a local that owns nothing
///     (relinquished). Each sub-case runs under both rollback methods, (A) open SubTransaction + regenerate then rolled
///     back and (B) inner commit inside a rolled-back TransactionGroup, with a full <c>Ownership.Take</c> census before
///     and after: (a) edits to existing elements, (b) an additive-only duct, (c) a new duct connected to an existing
///     unowned terminal. (d) is the positive control, a committed edit to an existing element, which must read as
///     owned or the census proves nothing. Decision rule (recorded, not asserted): any new owned element or workset
///     rules that case out for in-place rehearsal. File central only; never extrapolate to cloud worksharing.
///     After the control is synchronized, a second local verifies central holds the control edit and none of the
///     rolled-back ones. Evidence: <c>arm-2-borrow.json</c>.
/// </summary>
[TestFixture]
public sealed class RehearsalWorksharingBorrowProofTests {
    private const string ExistingMark = "PE-REHEARSAL-EXISTING", AddedMark = "PE-REHEARSAL-ADDED", ControlNote = "PE-REHEARSAL-CONTROL";

    [Test]
    public void Rolled_back_edits_additions_and_terminal_connections_against_a_positive_control(UIApplication ui) =>
        Probe.Run("2-borrow", p => {
            var app = ui.Application;
            var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), $"pe-rehearse-ws-{Guid.NewGuid():N}")).FullName;
            var central = Path.Combine(dir, "central.rvt");
            var local = Path.Combine(dir, "local.rvt");
            var local2 = Path.Combine(dir, "local2.rvt");
            Document? doc = null, second = null;
            try {
                long terminalId = 0;
                p.Phase("model_open", () => {
                    using var f = new PlacementFixture(ui, dir);
                    terminalId = f.Terminal();
                    f.Edit(() => Duct(f.Doc, new XYZ(0, -5, f.Z), new XYZ(10, -5, f.Z), ExistingMark));
                    f.Doc.EnableWorksharing("Shared Levels and Grids", "Workset1");
                    var save = new SaveAsOptions { OverwriteExistingFile = true, MaximumBackups = 1 };
                    save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
                    f.Doc.SaveAs(central, save);
                });
                WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central), ModelPathUtils.ConvertUserVisiblePathToModelPath(local));
                doc = p.Phase("model_open", () => app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local), new OpenOptions()));
                var d = doc;
                Relinquish(d);
                var baseline = Rehearse.Census(d);
                p.Body["baseline"] = baseline.Json;
                var existing = Marked(d, ExistingMark);
                var level = new FilteredElementCollector(d).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.ProjectElevation).First();
                var z = level.ProjectElevation + 9;
                var cases = new (string Name, Action Mutate)[] {
                    ("a-existing-edit", () => {
                        existing.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("rehearsal edit");
                        level.Name += " R";
                        d.ProjectInformation.Name = "PE rehearsal edit";
                    }),
                    ("b-additive-only", () => Duct(d, new XYZ(0, 20, z), new XYZ(10, 20, z), AddedMark)),
                    ("c-additive-terminal-connection", () => {
                        var port = Rehearse.Hvac(d.GetElement(terminalId.ToElementId())).Single();
                        var type = Rehearse.First<DuctType>(d, t => t.Shape == ConnectorProfileType.Round);
                        var duct = Autodesk.Revit.DB.Mechanical.Duct.Create(d, type.Id, level.Id, port, port.Origin + XYZ.BasisZ * 3);
                        duct.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set(AddedMark);
                    })
                };
                var rows = new JArray();
                foreach (var (name, mutate) in cases)
                foreach (var stage in new[] { "A", "B" }) {
                    var before = Rehearse.Census(d);
                    var inside = Rehearse.Stage(p, d, stage, mutate, () => new JObject { ["census_inside"] = Rehearse.Census(d).Json });
                    var after = Rehearse.Census(d);
                    var row = Row(name, stage == "A" ? "regenerate_rollback" : "inner_commit_group_rollback", before, after);
                    row["census_inside"] = inside["census_inside"];
                    row["transaction_statuses"] = inside["transaction_statuses"];
                    row["is_modified_after"] = d.IsModified;
                    // Reset between cases so each starts from zero owned; the census after relinquish is recorded.
                    Relinquish(d);
                    row["census_after_relinquish"] = Rehearse.Census(d).Json;
                    rows.Add(row);
                }
                p.Body["cases"] = rows;

                // (d) Positive control: a committed edit to an existing element must read as owned.
                var controlBefore = Rehearse.Census(d);
                Rehearse.Stage(p, d, "C", () => existing.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(ControlNote),
                    () => new JObject());
                var controlAfter = Rehearse.Census(d);
                var control = Row("d-positive-control", "committed", controlBefore, controlAfter);
                control["owned_count"] = controlAfter.Json["owned_count"]!.DeepClone();
                control["existing_owned"] = controlAfter.Owned.Contains(existing.Id.Value());
                p.Body["positive_control"] = control;

                p.Phase("sync", () => {
                    var sync = new SynchronizeWithCentralOptions { Comment = "PE rehearsal positive control" };
                    sync.SetRelinquishOptions(new RelinquishOptions(true));
                    d.SynchronizeWithCentral(new TransactWithCentralOptions(), sync);
                });
                p.Body["after_sync"] = Rehearse.Census(d).Json;

                // Second local: central holds the control edit and nothing a rolled-back case made.
                WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(central), ModelPathUtils.ConvertUserVisiblePathToModelPath(local2));
                second = p.Phase("model_open", () => app.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(local2), new OpenOptions()));
                var witness = Marked(second, ExistingMark);
                var verify = new JObject {
                    ["census"] = Rehearse.Census(second).Json,
                    ["control_comment"] = witness.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString(),
                    ["added_ducts_in_central"] = new FilteredElementCollector(second).OfClass(typeof(Duct)).Cast<Duct>()
                        .Count(x => PlacementFixture.Mark(x) == AddedMark),
                    ["project_name"] = second.ProjectInformation.Name,
                    ["level_names"] = new JArray(new FilteredElementCollector(second).OfClass(typeof(Level)).Cast<Level>().Select(l => l.Name).OrderBy(x => x))
                };
                p.Body["second_local"] = verify;
                p.Body["counters"] = new JObject {
                    ["ownership_census"] = baseline.Json["scanned"]!.DeepClone(),
                    ["cases"] = rows.Count,
                    ["scanned"] = baseline.Json["scanned"]!.DeepClone()
                };
                p.Body["in_place_ruled_out"] = new JArray(rows.Where(r => r["borrowed"]!.Value<bool>())
                    .Select(r => $"{r["case"]}/{r["method"]}"));
                Assert.Multiple(() => {
                    Assert.That(baseline.Owned, Is.Empty, "the relinquished local must start owning nothing");
                    Assert.That(controlAfter.Owned, Is.Not.Empty, "positive control: a committed edit must read as owned, or the census proves nothing");
                    Assert.That(verify["control_comment"]!.Value<string>(), Is.EqualTo(ControlNote));
                    Assert.That(verify["added_ducts_in_central"]!.Value<int>(), Is.Zero, "a rolled-back addition reached central");
                });
            } finally {
                Rehearse.Cleanup(
                    ("relinquish local", () => { if (doc is { IsValidObject: true }) Relinquish(doc); }),
                    Rehearse.Close(doc),
                    Rehearse.Close(second),
                    Rehearse.Delete(dir));
            }
        });

    private static JObject Row(string name, string method, (JObject Json, HashSet<long> Owned, HashSet<int> Worksets) before,
        (JObject Json, HashSet<long> Owned, HashSet<int> Worksets) after) {
        var newOwned = after.Owned.Except(before.Owned).OrderBy(x => x).ToList();
        var newWorksets = after.Worksets.Except(before.Worksets).OrderBy(x => x).ToList();
        return new JObject {
            ["case"] = name,
            ["method"] = method,
            ["census_before"] = before.Json,
            ["census_after"] = after.Json,
            ["new_owned"] = new JArray(newOwned),
            ["new_worksets"] = new JArray(newWorksets),
            ["borrowed"] = newOwned.Count > 0 || newWorksets.Count > 0
        };
    }

    private static void Relinquish(Document doc) =>
        WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions());

    private static Element Marked(Document doc, string mark) => new FilteredElementCollector(doc).OfClass(typeof(Duct))
        .Cast<Duct>().Single(x => PlacementFixture.Mark(x) == mark);

    private static Duct Duct(Document doc, XYZ from, XYZ to, string mark) {
        var system = Rehearse.First<MechanicalSystemType>(doc, t => t.SystemClassification == MEPSystemClassification.SupplyAir);
        var type = Rehearse.First<DuctType>(doc, t => t.Shape == ConnectorProfileType.Round);
        var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.ProjectElevation).First();
        var duct = Autodesk.Revit.DB.Mechanical.Duct.Create(doc, system.Id, type.Id, level.Id, from, to);
        duct.get_Parameter(BuiltInParameter.ALL_MODEL_MARK).Set(mark);
        return duct;
    }
}
