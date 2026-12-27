using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Ui;
using Pe.Revit.Placement;
using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.RevitData.Placement;
using System.IO;
using static Pe.Revit.Tests.PlacementFixture;

namespace Pe.Revit.Tests;

public sealed class PlacementDraftProofTests {
    private static string[] DraftReferences(PlacementFixture f) => f.Placeholders.SelectMany(Ports)
        .Select(c => $"{c.Owner.UniqueId}/{c.Id} -> " + string.Join(",", c.AllRefs.Cast<Connector>()
            .Where(p => p.Owner.Id != c.Owner.Id && p.ConnectorType is ConnectorType.End or ConnectorType.Curve)
            .Select(p => $"{p.Owner.UniqueId}/{p.Id}").OrderBy(x => x))).OrderBy(x => x).ToArray();

    [Test] public void Escaped_Commit_failure_restores_the_whole_draft(UIApplication ui) => FailedCommit(ui, false);
    [Test] public void Caught_Commit_failure_restores_the_whole_draft(UIApplication ui) => FailedCommit(ui, true);

    private static void FailedCommit(UIApplication ui, bool caught) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal();
        f.Solve(f.Intent(y: -8));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        f.Write(f.Placer.Keep);
        var kept = f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single().UniqueId;
        f.Solve(f.Intent(terminals: [id]));
        var branch = f.Placeholders.Single(d => Mark(d) == $"{id}#0");
        var end = LineOf(branch).GetEndPoint(1);
        Assert.That(end.Y, Is.GreaterThan(3));
        f.Edit(() => ((LocationCurve)branch.Location).Curve = Line.CreateBound(new XYZ(LineOf(branch).GetEndPoint(0).X, 3, end.Z), end));
        var before = f.Snapshot();
        var references = DraftReferences(f);
        var result = f.Script(caught
            ? """try { WriteLine(placer.Commit()); } catch (PlacementRefusedException ex) { WriteLine("caught: " + ex.Message); }"""
            : "WriteLine(placer.Commit());");
        if (caught) CaughtCleanly(result); else EscapedRolledBack(result);
        if (caught) Assert.That(result.Output, Does.Contain("caught: ").And.Contain("takeoff").IgnoreCase);
        else Assert.That(result.Diagnostics.Any(d => d.Message.Contains("takeoff", StringComparison.OrdinalIgnoreCase)), Is.True);
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(DraftReferences(f), Is.EqualTo(references));
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single().UniqueId, Is.EqualTo(kept));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings.Where(e => Tag(e) == DraftTag), Is.Empty, "zero partial fittings");
        Assert.That(f.Port(id).IsConnected, Is.False);
    }

    [Test] public void Escaped_Solve_failure_keeps_the_previous_draft(UIApplication ui) => FailedSolve(ui, false);
    [Test] public void Caught_Solve_failure_keeps_the_previous_draft(UIApplication ui) => FailedSolve(ui, true);

    private static void FailedSolve(UIApplication ui, bool caught) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent(name: "previous"));
        var before = f.Snapshot();
        var generation = f.Record!.Generation;
        var blocked = f.Intent(name: "refused", constraints: new {
            clearanceIn = 2, keepOut = new[] { new { name = "start blocker", min = new[] { -1d, -1d }, max = new[] { 1d, 1d } } }
        });
        var solve = $"WriteLine(placer.Solve({Literal(blocked)}));";
        var result = f.Script(caught
            ? $$"""try { {{solve}} } catch (PlacementRefusedException ex) { WriteLine("caught: " + ex.Message); }"""
            : solve);
        if (caught) CaughtCleanly(result); else EscapedRolledBack(result);
        if (caught) Assert.That(result.Output, Does.Contain("caught: SOLVE FAILED"));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the refused solve deleted the old draft inside its own unit");
        Assert.That(f.Record!.Generation, Is.EqualTo(generation));
        Assert.That(f.Record!.IntentName, Is.EqualTo("previous"));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."), "the surviving draft still validates");
    }

    [Test]
    public void Automatic_conversion_refuses_a_terminal_of_another_air_system_and_retains_the_draft(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal(system: DuctSystemType.ReturnAir);
        var report = f.Write(() => f.Placer.SolveAndCommitIfClean(f.Intent(terminals: [id])));
        Assert.That(report, Does.Contain("NOT COMMITTED").And.Contain("Draft retained").And.Not.Contain("KEEP:").And.Not.Contain("PLAN "));
        Assert.That(report, Does.Contain("incompatible duct system classification (duct SupplyAir vs terminal ReturnAir)"));
        Assert.That(f.Placeholders, Is.Not.Empty);
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty, "zero partial fittings");
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Empty, "no Keep");
        Assert.That(f.Port(id).IsConnected, Is.False);
    }

    [Test]
    public void Automatic_conversion_keeps_a_clean_route(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal();
        var report = f.Write(() => f.Placer.SolveAndCommitIfClean(f.Intent(terminals: [id])));
        Assert.That(report, Does.Contain("COMMITTED.").And.Contain("KEEP:").And.Not.Contain("NOT COMMITTED"));
        Assert.That(f.Placeholders, Is.Empty);
        Assert.That(f.Real, Is.Empty, "kept elements carry the kept tag");
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Not.Empty);
        Assert.That(Peer(f.Port(id)).Owner, Is.Not.Null);
    }

    [Test]
    public void A_converted_draft_refuses_a_second_Commit_and_a_copied_tag_breaks_identity(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        var copied = f.Placeholders.First();
        f.Edit(() => ElementTransformUtils.CopyElement(f.Doc, copied.Id, new XYZ(0, 4, 0)));
        var before = f.Snapshot();
        var stale = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(stale!.Message, Does.StartWith("stale draft"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        f.Solve(f.Intent());
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        var converted = f.Snapshot();
        var again = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(again!.Message, Does.StartWith("Draft already converted"));
        Assert.That(f.Snapshot(), Is.EqualTo(converted));
        f.Solve(f.Intent(y: 2));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings.Where(e => Tag(e) == DraftTag), Is.Empty);
    }

    [Test]
    public void A_foreign_wall_tagged_as_draft_survives_every_call_and_still_blocks(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        Wall? wall = null;
        f.Edit(() => wall = f.TaggedWall(new XYZ(5, -6, 0), new XYZ(15, -6, 0)));
        var id = wall!.Id.Value();
        var uid = wall.UniqueId;
        void Survives(string call) {
            var e = f.Doc.GetElement(uid);
            Assert.That(e, Is.Not.Null, $"{call} deleted the foreign wall");
            Assert.That(Tag(e!), Is.EqualTo(DraftTag), $"{call} retagged the foreign wall");
        }
        Assert.That(f.Solve(f.Intent()), Does.Contain("TRUNK CLEAR"));
        Survives("Solve");
        var preview = f.Write(() => f.Verbs().StartAt(10, -10).Toward(10, -2).Preview());
        Assert.That(preview, Does.Contain("| BLOCKED").And.Contain(id.ToString()).And.Not.Contain("| CLEAR"),
            "a route through the tagged wall is blocked by it, never cleared as self");
        Survives("Preview");
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        Survives("Commit");
        Assert.That(f.Write(f.Placer.Keep), Does.StartWith("KEEP:"));
        Survives("Keep");
        var kept = f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single().UniqueId;
        f.Solve(f.Intent(y: 4));
        Survives("a second Solve");
        var removed = 0;
        f.Edit(() => removed = f.Placer.Cleanup());
        Assert.That(removed, Is.GreaterThan(0));
        Assert.That(f.Placeholders, Is.Empty);
        Survives("Cleanup");
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single().UniqueId, Is.EqualTo(kept));
    }

    [Test]
    public void A_copied_real_duct_survives_every_call_and_still_blocks(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        var original = f.Real.Single();
        var originalId = original.UniqueId;
        ElementId? copyId = null;
        f.Edit(() => copyId = ElementTransformUtils.CopyElement(f.Doc, original.Id, new XYZ(0, 6, 0)).Single(i => f.Doc.GetElement(i) is Duct));
        var copy = (Duct)f.Doc.GetElement(copyId);
        var uid = copy.UniqueId;
        var line = $"{LineOf(copy).GetEndPoint(0)} -> {LineOf(copy).GetEndPoint(1)}";
        Assert.That(Tag(copy), Is.EqualTo(DraftTag), "the copy carries the draft tag");
        Assert.That(f.Record, Is.Not.Null, "the copy does not make the record ambiguous");
        void Survives(string call) {
            var e = f.Doc.GetElement(uid) as Duct;
            Assert.That(e, Is.Not.Null, $"{call} deleted the copied duct");
            Assert.That(Tag(e!), Is.EqualTo(DraftTag), $"{call} retagged the copied duct");
            Assert.That($"{LineOf(e!).GetEndPoint(0)} -> {LineOf(e!).GetEndPoint(1)}", Is.EqualTo(line));
        }
        var preview = f.Write(() => f.Verbs().StartAt(10, 3).Toward(10, 9).Preview());
        Assert.That(preview, Does.Contain("| BLOCKED").And.Contain(copyId!.Value().ToString()).And.Not.Contain("| CLEAR"),
            "a route through the copy is blocked by it, never cleared as self");
        Survives("Preview");
        f.Solve(f.Intent());
        Assert.That(f.Doc.GetElement(originalId), Is.Null, "the unkept recorded increment is still replaceable");
        Survives("Solve");
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        Survives("Commit");
        Assert.That(f.Write(f.Placer.Keep), Does.StartWith("KEEP:"));
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Select(d => d.UniqueId), Has.None.EqualTo(uid));
        Survives("Keep");
        f.Solve(f.Intent(y: -4));
        Survives("a second Solve");
        f.Edit(() => f.Placer.Cleanup());
        Assert.That(f.Placeholders, Is.Empty);
        Survives("Cleanup");
    }

    [Test]
    public void A_manually_tagged_placeholder_without_a_draft_survives_Cleanup_and_Solve(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var untouched = Manual(f);
        Assert.That(f.Record, Is.Null, "no draft record");
        var removed = -1;
        f.Edit(() => removed = f.Placer.Cleanup());
        Assert.That(removed, Is.Zero, "nothing of Placement's to clean");
        untouched("Cleanup");
        Assert.That(f.Solve(f.Intent()), Does.Contain("TRUNK CLEAR").And.Contain("CLEAR: 0 recorded members"));
        untouched("Solve");
        Assert.That(f.Placeholders, Has.Length.GreaterThan(1), "the new draft sits beside the manual placeholder");
        f.Edit(() => removed = f.Placer.Cleanup());
        Assert.That(removed, Is.GreaterThan(0));
        untouched("Cleanup of the draft");
        Assert.That(f.Placeholders, Has.Length.EqualTo(1), "only the manual placeholder is left");
    }

    [Test]
    public void A_manually_tagged_placeholder_survives_recovery_from_a_genuine_draft_copy(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var untouched = Manual(f, out var manual);
        var id = f.Terminal();
        f.Solve(f.Intent(terminals: [id]));
        var drafted = f.Placeholders.Where(d => d.UniqueId != manual).OrderBy(d => d.UniqueId, StringComparer.Ordinal).ToArray();
        Assert.That(drafted, Has.Length.GreaterThan(1));
        var draftedIds = drafted.Select(d => d.UniqueId).ToArray();
        var source = drafted.Last();
        ElementId? copyId = null;
        f.Edit(() => copyId = ElementTransformUtils.CopyElement(f.Doc, source.Id, new XYZ(0, 4, 0)).Single());
        var copy = (Duct)f.Doc.GetElement(copyId);
        var copyUid = copy.UniqueId;
        Assert.That(copy.IsPlaceholder && Tag(copy) == DraftTag, Is.True, "a genuine copy of a draft placeholder");
        var before = f.Snapshot();
        var stale = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(stale!.Message, Does.StartWith("stale draft"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        untouched("the refused Commit");
        Assert.That(f.Solve(f.Intent(terminals: [id])), Does.Contain($"CLEAR: {drafted.Length} recorded members")
            .And.Contain("plus 1 copied draft placeholders"));
        Assert.That(f.Doc.GetElement(copyUid), Is.Null, "the genuine copy is replaced");
        Assert.That(draftedIds.Select(f.Doc.GetElement), Is.All.Null, "the recorded draft is replaced");
        untouched("Solve");
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        untouched("Commit");
        Assert.That(Peer(f.Port(id)).Owner, Is.Not.Null);
    }

    private static Action<string> Manual(PlacementFixture f) => Manual(f, out _);

    private static Action<string> Manual(PlacementFixture f, out string uid) {
        Duct? made = null;
        f.Edit(() => made = f.ManualPlaceholder(new XYZ(-5, -20, f.Z), new XYZ(5, -20, f.Z)));
        var id = uid = made!.UniqueId;
        var line = $"{LineOf(made).GetEndPoint(0)} -> {LineOf(made).GetEndPoint(1)}";
        return call => {
            var e = f.Doc.GetElement(id) as Duct;
            Assert.That(e, Is.Not.Null, $"{call} deleted the manually tagged placeholder");
            Assert.That(e!.IsPlaceholder, Is.True, $"{call} converted the manually tagged placeholder");
            Assert.That(Tag(e), Is.EqualTo(DraftTag), $"{call} retagged the manually tagged placeholder");
            Assert.That($"{LineOf(e).GetEndPoint(0)} -> {LineOf(e).GetEndPoint(1)}", Is.EqualTo(line), $"{call} moved it");
        };
    }

    [Test]
    public void Resizing_a_placeholder_after_Solve_makes_the_draft_stale(UIApplication ui) =>
        StaleAfterEdit(ui, f => {
            var trunk = f.Placeholders.Single(d => Mark(d) == "trunk#0");
            Assert.That(trunk.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(48d / 12), Is.True);
        });

    [Test]
    public void Changing_a_placeholder_System_Type_after_Solve_makes_the_draft_stale(UIApplication ui) =>
        StaleAfterEdit(ui, f => {
            var returnAir = new FilteredElementCollector(f.Doc).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>()
                .First(t => t.SystemClassification == MEPSystemClassification.ReturnAir);
            var trunk = f.Placeholders.Single(d => Mark(d) == "trunk#0");
            Assert.That(trunk.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM).Set(returnAir.Id), Is.True);
            Assert.That(trunk.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM).AsElementId(), Is.EqualTo(returnAir.Id));
        });

    private static void StaleAfterEdit(UIApplication ui, Action<PlacementFixture> edit) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        var generation = f.Record!.Generation;
        f.Edit(() => edit(f));
        var before = f.Snapshot();
        var stale = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(stale!.Message, Does.StartWith("stale draft"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Record!.Generation, Is.EqualTo(generation));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty, "zero fittings");
        f.Solve(f.Intent());
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."), "a fresh solve of the edited model commits");
    }

    [Test]
    public void Placement_writes_without_an_open_transaction_refuse_without_changing_the_model(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var before = f.Snapshot();
        Assert.That(f.Doc.IsModifiable, Is.False);
        var calls = new (string Name, Func<object> Call)[] {
            ("Solve", () => f.Placer.Solve(f.Intent())), ("Commit", () => f.Placer.Commit()),
            ("Keep", () => f.Placer.Keep()), ("Cleanup", () => f.Placer.Cleanup()),
            ("SolveAndCommitIfClean", () => f.Placer.SolveAndCommitIfClean(f.Intent())),
            ("Verbs Commit", () => f.Verbs().StartAt(0, 0).Toward(10, 0).Commit()),
        };
        foreach (var (name, call) in calls) {
            var refused = Assert.Throws<PlacementRefusedException>(() => call(), name);
            Assert.That(refused!.Message, Does.Contain("open transaction on the target document").And.Contain("Transact(name, edit)"), name);
            Assert.That(refused.FailureKind, Is.EqualTo(PlacementFailureKind.TransactionFailed), name);
            Assert.That(PlacementBuildRules.ClassifyFailure(refused.Message), Is.EqualTo(refused.FailureKind), name);
        }
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Placeholders, Is.Empty);
    }

    [Test]
    public void Keep_refuses_an_unconverted_draft_and_leaves_every_tag(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        var before = f.Snapshot();
        var drafted = f.Placeholders.Length;
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Keep));
        Assert.That(refused!.Message, Does.StartWith("KEEP refused: the draft is not converted"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Placeholders, Has.Length.EqualTo(drafted).And.Length.GreaterThan(0));
        Assert.That(new FilteredElementCollector(f.Doc).WhereElementIsNotElementType().Where(e => Tag(e) == KeptTag), Is.Empty,
            "zero PEA-TK-DONE elements");
        var script = f.Script("""try { WriteLine(placer.Keep()); } catch (PlacementRefusedException ex) { WriteLine("caught: " + ex.Message); }""");
        CaughtCleanly(script);
        Assert.That(script.Output, Does.Contain("caught: KEEP refused"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
    }

    [Test]
    public void Reopen_preserves_the_binding_but_Save_As_invalidates_it(UIApplication ui) {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("placement-reopen");
        var path = Path.Combine(root, "Draft.rvt");
        string key;
        string[] before;
        using (var seed = new PlacementFixture(ui, root)) {
            seed.Doc.SaveAs(path);
            key = seed.Doc.DocumentKeyId();
            seed.Solve(seed.Intent());
            before = seed.Snapshot();
            seed.Doc.Save();
        }
        using (var reopened = new PlacementFixture(ui, root, path)) {
            Assert.That(reopened.Doc.DocumentKeyId(), Is.EqualTo(key));
            Assert.That(reopened.Snapshot(), Is.EqualTo(before));
            Assert.That(reopened.Write(reopened.Placer.Commit), Does.Contain("COMMITTED."));
        }
        using var copy = new PlacementFixture(ui, root, path);
        copy.Doc.SaveAs(Path.Combine(root, "Draft-copy.rvt"));
        Assert.That(copy.Doc.DocumentKeyId(), Is.Not.EqualTo(key));
        var unchanged = copy.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => copy.Write(copy.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("stale draft"));
        Assert.That(copy.Snapshot(), Is.EqualTo(unchanged));
        Assert.That(copy.Real, Is.Empty);
    }
}
