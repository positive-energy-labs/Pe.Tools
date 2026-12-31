using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json.Linq;
using Pe.App.Host;
using Pe.Revit.Extensions.FamDocument;
using PeSdk.Public.Db;
using PeSdk.Public.Identity;
using PeSdk.Public.Ui;
using Pe.Revit.Placement;
using Pe.Shared.RevitData.Placement;
using System.IO;
using static Pe.Revit.Tests.PlacementFixture;

namespace Pe.Revit.Tests;

public sealed class PlacementBuildProofTests {
    [Test]
    public void Staged_draft_rechecks_dragged_geometry_and_generation_before_automatic_keep(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var terminal = f.Terminal();
        var level = f.Level.Id.Value().ToString();
        PlacementInspection Inspect() => new DuctPlacer(f.Doc, level).InspectDraft();
        PlacementBuildOutcome Commit(PlacementInspection pin) => PlacementBuildOps.Execute(f.Doc, new(
            PlacementBuildAction.Convert, level, PlacementBuildMode.Automatic, ExpectedDocumentKey: pin.DocumentKey,
            ExpectedTerminalIds: [terminal], ExpectedGeneration: pin.Generation, ExpectedDraftDigest: pin.Digest));
        void Refused(PlacementInspection pin) {
            var before = f.Snapshot();
            var outcome = Commit(pin);
            Assert.That(outcome.State, Is.EqualTo(PlacementBuildState.Refused), outcome.Report);
            Assert.That(outcome.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft), outcome.Reason);
            Assert.That((outcome.PlacedElementIds.Count, outcome.ResidueCount), Is.EqualTo((0, 0)));
            Assert.That(f.Snapshot(), Is.EqualTo(before));
            Assert.That(f.Real, Is.Empty);
        }

        f.Solve(f.Intent(terminals: [terminal]));
        var first = Inspect();
        var member = f.Placeholders.First();
        var uid = member.UniqueId;
        f.Edit(() => ElementTransformUtils.MoveElement(f.Doc, member.Id, new XYZ(0, 0.5, 0)));
        var dragged = Inspect();
        Assert.That(dragged.Generation, Is.EqualTo(first.Generation));
        Assert.That(dragged.Digest, Is.Not.EqualTo(first.Digest));
        Assert.That(dragged.Members.Single(m => m.UniqueId == uid).Geometry,
            Is.Not.EqualTo(first.Members.Single(m => m.UniqueId == uid).Geometry));
        Refused(first);
        f.Solve(f.Intent(terminals: [terminal]));
        var successor = Inspect();
        Assert.That(successor.Generation, Is.Not.EqualTo(first.Generation));
        Refused(dragged);
        var kept = Commit(successor);
        Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Kept), kept.Report);
        Assert.That(kept.CheckedGeneration, Is.EqualTo(successor.Generation));
        Assert.That(kept.JointsVerified && kept.ClearanceVerified, Is.True);
        Assert.That(f.Record, Is.Null);
        Assert.That(Peer(f.Port(terminal)).Owner, Is.Not.Null);
    }

    [Test]
    public void Manual_conversion_refuses_late_blocker_with_zero_residue_and_preserves_unrelated_lookalike_placeholder(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var lookalike = PlantLookalike(f, out var lookalikeUid);
        var terminalId = f.Terminal();
        var levelKey = f.Level.Id.Value().ToString();

        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve,
            levelKey,
            PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [terminalId]),
            ExpectedDocumentKey: f.Doc.DocumentKeyId(),
            ExpectedTerminalIds: [terminalId]));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted));
        lookalike("Solve");

        Pipe? blocker = null;
        f.Edit(() => blocker = f.CrossPipe(0, f.Z));
        var before = f.Snapshot();

        var refused = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert,
            levelKey,
            PlacementBuildMode.Manual,
            ExpectedDocumentKey: f.Doc.DocumentKeyId(),
            ExpectedTerminalIds: [terminalId],
            ExpectedGeneration: solved.Generation));

        Assert.That(refused.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refused.FailureKind, Is.EqualTo(PlacementFailureKind.Collision));
        Assert.That(refused.Kept, Is.False);
        Assert.That(refused.Replaceable, Is.False);
        Assert.That(refused.DraftRetained, Is.True);
        Assert.That(refused.ResidueCount, Is.Zero);
        Assert.That(refused.PlacedElementIds, Is.Empty);
        Assert.That(refused.Blocker, Does.Contain(blocker!.Id.Value().ToString()));

        Assert.That(f.Snapshot(), Is.EqualTo(before), "exact prior draft restored with zero residue");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty);
        Assert.That(f.Port(terminalId).IsConnected, Is.False);
        lookalike("Refused manual Convert on late blocker");
        Assert.That(f.Doc.GetElement(lookalikeUid), Is.Not.Null);
    }

    [Test]
    public void Manual_conversion_refuses_joint_failure_with_zero_residue_and_preserves_unrelated_lookalike_placeholder(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var lookalike = PlantLookalike(f, out _);
        var terminalId = f.Terminal();
        var levelKey = f.Level.Id.Value().ToString();

        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve,
            levelKey,
            PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [terminalId])));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted));

        var branch = f.Placeholders.Single(d => Mark(d) == $"{terminalId}#0");
        var end = LineOf(branch).GetEndPoint(1);
        f.Edit(() => ((LocationCurve)branch.Location).Curve = Line.CreateBound(new XYZ(LineOf(branch).GetEndPoint(0).X, 3, end.Z), end));
        var before = f.Snapshot();

        var refused = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert,
            levelKey,
            PlacementBuildMode.Manual,
            ExpectedGeneration: solved.Generation));

        Assert.That(refused.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refused.FailureKind, Is.EqualTo(PlacementFailureKind.JointFailure));
        Assert.That(refused.DraftRetained, Is.True);
        Assert.That(refused.ResidueCount, Is.Zero);
        Assert.That(refused.PlacedElementIds, Is.Empty);
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty);
        Assert.That(f.Port(terminalId).IsConnected, Is.False);
        lookalike("Refused manual Convert on joint failure");
    }

    [Test]
    public void Route_back_through_connected_terminal_is_refused_with_zero_residue(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var terminalId = f.Terminal(heightFt: 4, topFt: 2);
        var port = f.Port(terminalId).Origin;
        var levelKey = f.Level.Id.Value().ToString();

        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve,
            levelKey,
            PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [terminalId])));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted));

        var branch = f.Placeholders.Where(d => Mark(d)!.StartsWith($"{terminalId}#")).OrderBy(Index).ToArray();
        Assert.That(branch, Has.Length.EqualTo(4));
        var branchIds = branch.Select(d => d.Id).ToArray();
        var ends = branch.Select(LineOf).Select(l => (A: l.GetEndPoint(0), B: l.GetEndPoint(1))).ToArray();
        var start = ends[0].A;
        var over = ends[^1].A.Z;

        XYZ[] loopBack = [start, new(start.X, port.Y + 4, start.Z), new(start.X, port.Y + 4, over), ends[^1].A, port];
        f.Edit(() => {
            for (var i = 0; i < branchIds.Length; i++)
                ((LocationCurve)f.Doc.GetElement(branchIds[i]).Location).Curve = Line.CreateBound(loopBack[i], loopBack[i + 1]);
        });
        var before = f.Snapshot();

        var refused = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert,
            levelKey,
            PlacementBuildMode.Manual,
            ExpectedGeneration: solved.Generation));

        Assert.That(refused.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refused.FailureKind, Is.EqualTo(PlacementFailureKind.TerminalLoop));
        Assert.That(refused.DraftRetained, Is.True);
        Assert.That(refused.ResidueCount, Is.Zero);
        Assert.That(refused.PlacedElementIds, Is.Empty);
        Assert.That(refused.Blocker, Does.Contain(terminalId.ToString()));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty);
        Assert.That(f.Port(terminalId).IsConnected, Is.False);

        var sideTerminalId = PlaceSideFacing(f, ui, BuiltInCategory.OST_DuctTerminal, x: 10, y: 10);
        var sidePort = f.Port(sideTerminalId);
        Assert.That(sidePort.CoordinateSystem.BasisZ.X, Is.GreaterThan(0.99), "connector faces +X");
        var preview = f.Write(() => f.Verbs().StartAt(2, 0).Toward(2, 20).BranchTo(sideTerminalId, sizeIn: 8, stubFt: 1.5).Commit());
        var stubPlaceholder = f.Placeholders.Where(d => Mark(d)!.StartsWith($"{sideTerminalId}#")).OrderBy(Index).Last();
        var stubLine = LineOf(stubPlaceholder);
        Assert.That(stubLine.GetEndPoint(0).X, Is.GreaterThan(sidePort.Origin.X),
            "stub must start on the outward (+X) side of the connector face, never flipped behind the terminal body");
        Console.WriteLine(preview);
    }

    [Test]
    public void Build_winner_flow_remove_blocker_convert_verify_joints_and_clearance_keep_undo_reopen(UIApplication ui) {
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("placement-j11-winner");
        var savedPath = Path.Combine(root, "Winner.rvt");
        long terminalId;
        IReadOnlyList<string> keptUniqueIds;

        using (var f = new PlacementFixture(ui, root)) {
            f.Doc.SaveAs(savedPath);
            var docKey = f.Doc.DocumentKeyId();
            var levelKey = f.Level.Id.Value().ToString();
            terminalId = f.Terminal();

            var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
                PlacementBuildAction.Solve,
                levelKey,
                PlacementBuildMode.Manual,
                IntentJson: f.Intent(terminals: [terminalId]),
                ExpectedDocumentKey: docKey,
                ExpectedTerminalIds: [terminalId]));
            Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted));
            Assert.That(solved.TargetRecheck.Passed, Is.True);

            Pipe? lateBlocker = null;
            f.Edit(() => lateBlocker = f.CrossPipe(0, f.Z));
            var blocked = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
                PlacementBuildAction.Convert,
                levelKey,
                PlacementBuildMode.Manual,
                ExpectedDocumentKey: docKey,
                ExpectedTerminalIds: [terminalId],
                ExpectedGeneration: solved.Generation));
            Assert.That(blocked.State, Is.EqualTo(PlacementBuildState.Refused));
            Assert.That(blocked.FailureKind, Is.EqualTo(PlacementFailureKind.Collision));
            Assert.That(blocked.DraftRetained, Is.True);
            Assert.That(blocked.ResidueCount, Is.Zero);

            f.Edit(() => f.Doc.Delete(lateBlocker!.Id));

            var converted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
                PlacementBuildAction.Convert,
                levelKey,
                PlacementBuildMode.Manual,
                ExpectedDocumentKey: docKey,
                ExpectedTerminalIds: [terminalId],
                ExpectedGeneration: solved.Generation));
            Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted));
            Assert.That(converted.Kept, Is.False);
            Assert.That(converted.Replaceable, Is.True);
            Assert.That(converted.JointsVerified, Is.True);
            Assert.That(converted.ClearanceVerified, Is.True);
            Assert.That(converted.PlacedElementIds, Is.Not.Empty);
            Assert.That(f.Record, Is.Not.Null, "converted increment stays replaceable until Keep");
            _ = f.CheckBranch(terminalId, 10);

            var kept = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
                PlacementBuildAction.Keep,
                levelKey,
                PlacementBuildMode.Manual,
                ExpectedDocumentKey: docKey,
                ExpectedTerminalIds: [terminalId],
                ExpectedGeneration: converted.Generation));
            Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Kept));
            Assert.That(kept.Kept, Is.True);
            Assert.That(kept.Replaceable, Is.False);
            Assert.That(f.Record, Is.Null, "Keep releases DraftIdentity");
            Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Not.Empty);
            keptUniqueIds = kept.PlacedUniqueIds;
            f.Doc.Save();
        }

        using (var reopened = new PlacementFixture(ui, root, savedPath)) {
            Assert.That(reopened.Record, Is.Null);
            Assert.That(reopened.Placeholders, Is.Empty);
            foreach (var uid in keptUniqueIds) {
                var elem = reopened.Doc.GetElement(uid);
                Assert.That(elem, Is.Not.Null, $"kept element {uid} survived reopen");
                Assert.That(Tag(elem!), Is.EqualTo(KeptTag));
            }
            Assert.That(Peer(reopened.Port(terminalId)).Owner, Is.Not.Null);
        }
    }

    [Test]
    public void Keep_refuses_after_a_blocker_is_inserted_between_convert_and_keep(UIApplication ui) =>
        KeepRefusesAfterTamper(ui, PlacementFailureKind.Collision, f => f.Edit(() => f.CrossPipe(0, f.Z)));

    [Test]
    public void Keep_refuses_after_a_joint_is_disconnected_between_convert_and_keep(UIApplication ui) =>
        KeepRefusesAfterTamper(ui, PlacementFailureKind.JointFailure, (f, terminalId) => f.Edit(() => {
            var port = f.Port(terminalId);
            port.DisconnectFrom(Peer(port));
        }));

    [Test]
    public void Keep_refuses_after_a_non_holder_member_is_deleted_between_convert_and_keep(UIApplication ui) =>
        KeepRefusesAfterTamper(ui, PlacementFailureKind.StaleDraft, f => f.Edit(() => {
            var nonHolder = DraftIdentity.Members(f.Doc).OrderBy(e => e.UniqueId, StringComparer.Ordinal).Skip(1).First();
            f.Doc.Delete(nonHolder.Id);
        }));

    private static void KeepRefusesAfterTamper(UIApplication ui, PlacementFailureKind expected, Action<PlacementFixture> tamper) =>
        KeepRefusesAfterTamper(ui, expected, (f, _) => tamper(f));

    private static void KeepRefusesAfterTamper(UIApplication ui, PlacementFailureKind expected, Action<PlacementFixture, long> tamper) {
        using var f = new PlacementFixture(ui);
        var docKey = f.Doc.DocumentKeyId();
        var levelKey = f.Level.Id.Value().ToString();
        var terminalId = f.Terminal();
        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [terminalId]), ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId]));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        var converted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual,
            ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId], ExpectedGeneration: solved.Generation));
        Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted), converted.Report);
        Assert.That(f.Record?.Converted?.Joints, Is.Not.Empty, "Convert records the joint graph Keep re-verifies");

        tamper(f, terminalId);
        var before = f.Snapshot();
        var kept = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Keep, levelKey, PlacementBuildMode.Manual,
            ExpectedDocumentKey: docKey, ExpectedGeneration: converted.Generation));

        Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Refused), kept.Report);
        Assert.That(kept.FailureKind, Is.EqualTo(expected), kept.Reason);
        Assert.That((kept.Kept, kept.JointsVerified, kept.ClearanceVerified, kept.ResidueCount), Is.EqualTo((false, false, false, 0)));
        Assert.That(kept.Reason, Does.Contain("stays recorded and replaceable"));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "a refused Keep changes nothing");
        Assert.That(f.Record, Is.Not.Null, "the increment keeps its record: still replaceable");
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Empty, "nothing was retagged as kept");
    }

    [Test]
    public void Re_solving_a_converted_increment_after_a_designer_move_refuses_and_keeps_the_move(UIApplication ui) =>
        EditedIncrementSurvives(ui, PlacementBuildAction.Solve, PlacementBuildMode.Manual, (f, duct) => {
            ElementTransformUtils.MoveElement(f.Doc, duct.Id, new XYZ(0, 1.5, 0));
            return d => $"{LineOf(d).GetEndPoint(0)} -> {LineOf(d).GetEndPoint(1)}";
        });

    [Test]
    public void Automatic_replacement_of_a_converted_increment_after_a_designer_resize_refuses_and_keeps_the_size(UIApplication ui) =>
        EditedIncrementSurvives(ui, PlacementBuildAction.Convert, PlacementBuildMode.Automatic, (f, duct) => {
            Assert.That(duct.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(18d / 12), Is.True);
            return d => d.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).AsDouble().ToString("F6");
        });

    [Test]
    public void Re_solving_a_converted_increment_after_a_designer_comment_refuses_and_keeps_the_comment(UIApplication ui) =>
        EditedIncrementSurvives(ui, PlacementBuildAction.Solve, PlacementBuildMode.Manual, (_, duct) => {
            Assert.That(duct.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("designer: hold this run"), Is.True);
            return d => d.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString();
        });

    [Test]
    public void Re_solving_a_converted_increment_after_a_same_size_duct_type_swap_refuses_and_keeps_the_type(UIApplication ui) =>
        EditedIncrementSurvives(ui, PlacementBuildAction.Solve, PlacementBuildMode.Manual, (_, duct) => {
            var width = duct.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).AsDouble();
            var swap = duct.DuctType.Duplicate("Pe proof same-size swap");
            duct.ChangeTypeId(swap.Id);
            Assert.That(duct.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).AsDouble(), Is.EqualTo(width).Within(1e-9), "same size");
            return d => d.GetTypeId().Value().ToString();
        });

    [Test]
    public void Keep_refuses_a_converted_increment_whose_comments_the_designer_edited(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var (docKey, levelKey, converted) = ConvertTrunk(f);
        var uid = converted.PlacedUniqueIds.First(u => f.Doc.GetElement(u) is Duct);
        f.Edit(() => Assert.That(f.Doc.GetElement(uid).get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set("designer note"), Is.True));
        var before = f.Snapshot();
        var kept = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Keep, levelKey, ExpectedDocumentKey: docKey, ExpectedGeneration: converted.Generation));
        Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Refused), kept.Report);
        Assert.That(kept.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft), kept.Reason);
        Assert.That(kept.Reason, Does.Contain("re-commented"));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "a refused Keep changes nothing");
        Assert.That(f.Doc.GetElement(uid).get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString(), Is.EqualTo("designer note"),
            "Keep never overwrites the designer's comment with its kept tag");
    }

    [Test]
    public void Keep_citing_a_rehearsed_draft_keeps_only_an_increment_converted_from_that_draft(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var docKey = f.Doc.DocumentKeyId();
        var levelKey = f.Level.Id.Value().ToString();
        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent(), ExpectedDocumentKey: docKey));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        var rehearsed = DuctPlacer.CurrentDraft(f.Doc)!;
        f.Edit(() => ElementTransformUtils.MoveElement(f.Doc, f.Placeholders.First().Id, new XYZ(0, 0.5, 0)));
        var dragged = DuctPlacer.CurrentDraft(f.Doc)!;
        Assert.That(dragged.Generation, Is.EqualTo(rehearsed.Generation), "a drag keeps the generation");
        Assert.That(dragged.Digest, Is.Not.EqualTo(rehearsed.Digest), "a drag is new content");

        var converted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual, ExpectedDocumentKey: docKey, ExpectedGeneration: solved.Generation));
        Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted), converted.Report);
        var before = f.Snapshot();

        var citing = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Keep, levelKey, ExpectedDocumentKey: docKey,
            ExpectedGeneration: rehearsed.Generation, ExpectedDraftDigest: rehearsed.Digest));
        Assert.That(citing.State, Is.EqualTo(PlacementBuildState.Refused), citing.Report);
        Assert.That(citing.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft), citing.Reason);
        Assert.That(citing.Reason, Does.Contain("converted from other content"));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the refused Keep changes nothing");
        Assert.That(f.Record, Is.Not.Null, "the increment stays recorded and replaceable");

        var lineage = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Keep, levelKey, ExpectedDocumentKey: docKey,
            ExpectedGeneration: dragged.Generation, ExpectedDraftDigest: dragged.Digest));
        Assert.That(lineage.State, Is.EqualTo(PlacementBuildState.Kept), lineage.Reason ?? lineage.Report);
    }

    [Test]
    public void Re_solving_an_unchanged_converted_increment_replaces_it(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var (docKey, levelKey, converted) = ConvertTrunk(f);
        var replaced = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(y: 3), ExpectedDocumentKey: docKey, ExpectedGeneration: converted.Generation));
        Assert.That(replaced.State, Is.EqualTo(PlacementBuildState.Drafted), replaced.Report);
        Assert.That(replaced.CheckedGeneration, Is.EqualTo(converted.Generation));
        Assert.That(replaced.Generation, Is.Not.EqualTo(converted.Generation));
        Assert.That(converted.PlacedUniqueIds.Select(u => f.Doc.GetElement(u)), Is.All.Null, "the unchanged increment was replaced");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Placeholders, Is.Not.Empty);
    }

    [Test]
    public void A_solve_with_an_intent_still_binds_its_pinned_generation(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var docKey = f.Doc.DocumentKeyId();
        var levelKey = f.Level.Id.Value().ToString();
        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent(), ExpectedDocumentKey: docKey));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        var before = f.Snapshot();
        var pinned = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent(y: 3),
            ExpectedDocumentKey: docKey, ExpectedGeneration: Guid.NewGuid().ToString("D")));
        Assert.That(pinned.State, Is.EqualTo(PlacementBuildState.Refused), pinned.Report);
        Assert.That(pinned.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft), pinned.Reason);
        Assert.That(f.Snapshot(), Is.EqualTo(before), "a mis-pinned solve replaces nothing");
        Assert.That(f.Record!.Generation.ToString("D"), Is.EqualTo(solved.Generation));
    }

    private static (string DocKey, string LevelKey, PlacementBuildOutcome Converted) ConvertTrunk(PlacementFixture f) {
        var docKey = f.Doc.DocumentKeyId();
        var levelKey = f.Level.Id.Value().ToString();
        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent(), ExpectedDocumentKey: docKey));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        var converted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual,
            ExpectedDocumentKey: docKey, ExpectedGeneration: solved.Generation));
        Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted), converted.Report);
        Assert.That(f.Real, Is.Not.Empty);
        return (docKey, levelKey, converted);
    }

    private static void EditedIncrementSurvives(UIApplication ui, PlacementBuildAction action, PlacementBuildMode mode,
        Func<PlacementFixture, Duct, Func<Duct, string>> edit) {
        using var f = new PlacementFixture(ui);
        var (docKey, levelKey, converted) = ConvertTrunk(f);
        var duct = f.Real.First();
        var uid = duct.UniqueId;
        Func<Duct, string>? read = null;
        f.Edit(() => read = edit(f, duct));
        var edited = read!((Duct)f.Doc.GetElement(uid));
        var before = f.Snapshot();

        var replaced = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            action, levelKey, mode, IntentJson: f.Intent(y: 3), ExpectedDocumentKey: docKey));

        Assert.That(replaced.State, Is.EqualTo(PlacementBuildState.Refused), replaced.Report);
        Assert.That(replaced.FailureKind, Is.EqualTo(PlacementFailureKind.DraftEdited), replaced.Reason);
        Assert.That(replaced.Reason, Does.Contain(uid));
        Assert.That((replaced.Kept, replaced.ResidueCount, replaced.PlacedElementIds.Count), Is.EqualTo((false, 0, 0)));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the refused replacement deleted nothing");
        Assert.That(f.Doc.GetElement(uid) is Duct survivor ? read(survivor) : null, Is.EqualTo(edited), "the designer's edit stands");
        Assert.That(f.Record?.Generation.ToString("D"), Is.EqualTo(converted.Generation), "the increment keeps its record");
        Assert.That(f.Placeholders, Is.Empty, "no new draft was made");
    }

    [Test]
    public void Automatic_conversion_keeps_clean_route_and_rolls_back_on_late_blocker_preserving_lookalike(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var lookalike = PlantLookalike(f, out _);
        var terminalId = f.Terminal();
        var levelKey = f.Level.Id.Value().ToString();
        var docKey = f.Doc.DocumentKeyId();

        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [terminalId])));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted));

        Pipe? blocker = null;
        f.Edit(() => blocker = f.CrossPipe(0, f.Z));
        var beforeDraft = f.Snapshot();

        var autoRefusedExisting = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Automatic,
            ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId], ExpectedGeneration: solved.Generation));
        Assert.That(autoRefusedExisting.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(autoRefusedExisting.FailureKind, Is.EqualTo(PlacementFailureKind.Collision));
        Assert.That(autoRefusedExisting.Kept, Is.False);
        Assert.That(autoRefusedExisting.DraftRetained, Is.True);
        Assert.That(autoRefusedExisting.ResidueCount, Is.Zero);
        Assert.That(f.Snapshot(), Is.EqualTo(beforeDraft));
        lookalike("Automatic refusal on existing draft");

        f.Edit(() => f.Doc.Delete(blocker!.Id));
        var autoKept = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Automatic,
            ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId], ExpectedGeneration: solved.Generation));

        Assert.That(autoKept.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(autoKept.Kept, Is.True);
        Assert.That(autoKept.Replaceable, Is.False);
        Assert.That(autoKept.JointsVerified, Is.True);
        Assert.That(autoKept.ClearanceVerified, Is.True);
        Assert.That(autoKept.PlacedElementIds, Is.Not.Empty);
        Assert.That(f.Record, Is.Null);
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Not.Empty);
        Assert.That(Peer(f.Port(terminalId)).Owner, Is.Not.Null);
        lookalike("Automatic convert + keep");
    }

    [Test]
    public void PlacementBuildOps_live_target_recheck_refuses_wrong_document_or_missing_terminal_without_mutation(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var levelKey = f.Level.Id.Value().ToString();
        var before = f.Snapshot();

        var wrongDoc = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(), ExpectedDocumentKey: "doc:wrong-model"));
        Assert.That(wrongDoc.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(wrongDoc.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(wrongDoc.TargetRecheck.Passed, Is.False);
        Assert.That(wrongDoc.TargetRecheck.DocumentMatched, Is.False);
        Assert.That(f.Snapshot(), Is.EqualTo(before));

        var missingTerminal = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(), ExpectedTerminalIds: [99999999]));
        Assert.That(missingTerminal.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(missingTerminal.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(missingTerminal.TargetRecheck.Passed, Is.False);
        Assert.That(missingTerminal.TargetRecheck.CheckedTerminals.Single().Exists, Is.False);
        Assert.That(f.Snapshot(), Is.EqualTo(before));

        var returnTerminal = f.Terminal(system: DuctSystemType.ReturnAir);
        var beforeReturn = f.Snapshot();
        var incompatible = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [returnTerminal]), ExpectedTerminalIds: [returnTerminal]));
        Assert.That(incompatible.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(incompatible.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(incompatible.TargetRecheck.CheckedTerminals.Single().SystemCompatible, Is.False);
        Assert.That(f.Snapshot(), Is.EqualTo(beforeReturn));

        var drafted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent()));
        Assert.That(drafted.State, Is.EqualTo(PlacementBuildState.Drafted));
        var beforeKeep = f.Snapshot();
        var refusedKeep = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Keep, levelKey, PlacementBuildMode.Manual));
        Assert.That(refusedKeep.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refusedKeep.FailureKind, Is.EqualTo(PlacementFailureKind.StaleDraft));
        Assert.That(refusedKeep.DraftRetained, Is.True);
        Assert.That(f.Snapshot(), Is.EqualTo(beforeKeep));

        var manualWithIntent = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent()));
        Assert.That(manualWithIntent.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(manualWithIntent.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(manualWithIntent.Reason, Does.Contain("Manual conversion"));
        Assert.That(f.Snapshot(), Is.EqualTo(beforeKeep));

        var termA = f.Terminal(x: 6);
        var termB = f.Terminal(x: 14);
        var solvedB = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual,
            IntentJson: f.Intent(terminals: [termB]), ExpectedTerminalIds: [termB]));
        Assert.That(solvedB.State, Is.EqualTo(PlacementBuildState.Drafted));
        var beforeMismatch = f.Snapshot();
        var mismatchedTarget = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual,
            ExpectedTerminalIds: [termA]));
        Assert.That(mismatchedTarget.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(mismatchedTarget.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(mismatchedTarget.TargetRecheck.Passed, Is.False);
        Assert.That(mismatchedTarget.Reason, Does.Contain(termA.ToString()).And.Contain(termB.ToString()));
        Assert.That(f.Snapshot(), Is.EqualTo(beforeMismatch));
        Assert.That(f.Port(termA).IsConnected, Is.False);
        Assert.That(f.Port(termB).IsConnected, Is.False);
    }

    [Test]
    public void Automatic_conversion_with_fresh_intent_rolls_back_with_zero_residue_and_keeps_when_clear_preserving_lookalike(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var lookalike = PlantLookalike(f, out _);
        var terminalId = f.Terminal();
        var levelKey = f.Level.Id.Value().ToString();
        var docKey = f.Doc.DocumentKeyId();

        Pipe? blocker = null;
        f.Edit(() => blocker = f.CrossPipe(0, f.Z));
        var beforeFresh = f.Snapshot();

        var refusedFresh = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Automatic,
            IntentJson: f.Intent(terminals: [terminalId]),
            ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId]));
        Assert.That(refusedFresh.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refusedFresh.Kept, Is.False);
        Assert.That(refusedFresh.DraftRetained, Is.False);
        Assert.That(refusedFresh.Generation, Is.Null, "rolled-back fresh automatic build must not report a dead generation");
        Assert.That(refusedFresh.ResidueCount, Is.Zero);
        Assert.That(f.Snapshot(), Is.EqualTo(beforeFresh));
        Assert.That(f.Record, Is.Null);
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty);
        Assert.That(f.Port(terminalId).IsConnected, Is.False);
        lookalike("Refused fresh Automatic Convert with IntentJson");

        f.Edit(() => f.Doc.Delete(blocker!.Id));
        var keptFresh = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Automatic,
            IntentJson: f.Intent(terminals: [terminalId]),
            ExpectedDocumentKey: docKey, ExpectedTerminalIds: [terminalId]));
        Assert.That(keptFresh.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(keptFresh.Kept, Is.True);
        Assert.That(keptFresh.Replaceable, Is.False);
        Assert.That(keptFresh.JointsVerified, Is.True);
        Assert.That(keptFresh.ClearanceVerified, Is.True);
        Assert.That(keptFresh.PlacedElementIds, Is.Not.Empty);
        Assert.That(f.Record, Is.Null);
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag), Is.Not.Empty);
        Assert.That(Peer(f.Port(terminalId)).Owner, Is.Not.Null);
        lookalike("Fresh Automatic Convert + Keep with IntentJson");
    }

    [Test]
    public void An_exact_path_is_drafted_and_converted_on_its_points_and_reports_both_open_ends(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        const double gap = 2d / 12 + 0.01;
        double[][] points = [[0, 0, f.Z], [10, 0, f.Z], [10, 10, f.Z]];
        var equipment = PlaceSideFacing(f, ui, BuiltInCategory.OST_MechanicalEquipment, x: -gap, y: 0);
        var duct = RealDuct(f, new XYZ(10, 10 + gap, f.Z), new XYZ(10, 15 + gap, f.Z));

        var solved = SolvePath(f, points, equipment, duct);
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        AssertDraftedOn(f, points);
        AssertBothEndsOpen(solved.Report);

        var converted = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, f.Level.Id.Value().ToString(), PlacementBuildMode.Manual, ExpectedGeneration: solved.Generation));
        Assert.That(converted.State, Is.EqualTo(PlacementBuildState.Converted), converted.Report);
        AssertBothEndsOpen(converted.Report);
        var built = f.Real.Select(LineOf).Select(l => (A: l.GetEndPoint(0), B: l.GetEndPoint(1))).ToArray();
        Console.WriteLine("[built] " + string.Join("; ", built.Select(l => $"{l.A} -> {l.B}")));
        Assert.That(built, Has.Length.EqualTo(2), "one duct per leg");
        var legs = Legs(points);
        foreach (var (a, b) in built)
            Assert.That(legs.Any(leg => leg.Distance(a) < 0.001 && leg.Distance(b) < 0.001), Is.True, $"{a} -> {b} left the path");
        foreach (var open in new[] { points[0], points[^1] })
            Assert.That(built.SelectMany(l => new[] { l.A, l.B }).Min(p => p.DistanceTo(At(open))), Is.LessThan(0.001), "the open end moved");
        Assert.That(Ports(f.Doc.GetElement(duct.ToElementId())).Concat([f.Port(equipment)]).Any(c => c.IsConnected), Is.False,
            "Pe never joins an end by itself");

        void AssertBothEndsOpen(string report) {
            var lines = report.Split('\n').Where(l => l.Contains("Not connected: the duct stops 2.1 in from")).ToArray();
            Assert.That(lines, Has.Length.EqualTo(2), report);
            Assert.That(lines[0], Does.Contain(equipment.ToString()).And.Contain("Pe does not connect equipment. Join it in Revit."));
            Assert.That(lines[1], Does.Contain(duct.ToString()).And.Contain("Join it in Revit.").And.Not.Contain("equipment"));
            Assert.That(report, Does.Not.Contain("OK (stub range)"));
        }
    }

    [Test]
    public void An_exact_path_keeps_more_bends_than_the_default_limit_and_reports_ends_without_an_element(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var points = Enumerable.Range(0, 12).Select(i => new[] { 5d * ((i + 1) / 2), 5d * (i / 2), f.Z }).ToArray();
        var solved = SolvePath(f, points);
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        AssertDraftedOn(f, points);
        Assert.That(solved.Report, Does.Contain("Not connected: no element was given for path.from")
            .And.Contain("Not connected: no element was given for path.to"));
    }

    [Test]
    public void A_blocked_unconfirmed_or_sloped_path_refuses_and_keeps_the_earlier_draft(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var earlier = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, f.Level.Id.Value().ToString(), PlacementBuildMode.Manual, IntentJson: f.Intent()));
        Assert.That(earlier.State, Is.EqualTo(PlacementBuildState.Drafted), earlier.Report);
        Pipe? pipe = null;
        f.Edit(() => pipe = f.CrossPipe(20, f.Z));
        var before = f.Snapshot();

        var blocked = Refuses([[0, 20, f.Z], [20, 20, f.Z]], PlacementFailureKind.Collision);
        Assert.That(blocked.Blocker, Does.Contain(pipe!.Id.Value().ToString()));
        Assert.That(blocked.Reason, Does.StartWith("This route is blocked by " + blocked.Blocker));

        var diagonal = Refuses([[0, 40, f.Z], [10, 50, f.Z]], PlacementFailureKind.UnresolvedCheck);
        Assert.That(diagonal.Reason, Does.StartWith("Couldn't confirm this route is clear: "));

        var sloped = Refuses([[0, 40, f.Z], [20, 40, f.Z + 0.5]], PlacementFailureKind.TargetInvalid);
        Assert.That(sloped.Reason, Does.Contain("one elevation"));

        PlacementBuildOutcome Refuses(double[][] points, PlacementFailureKind kind) {
            var refused = SolvePath(f, points);
            Assert.That(refused.State, Is.EqualTo(PlacementBuildState.Refused), refused.Report);
            Assert.That(refused.FailureKind, Is.EqualTo(kind), refused.Reason);
            Assert.That((refused.DraftRetained, refused.ResidueCount, refused.Generation), Is.EqualTo((true, 0, earlier.Generation)));
            Assert.That(f.Snapshot(), Is.EqualTo(before), "the earlier draft is untouched");
            return refused;
        }
    }

    private static PlacementBuildOutcome SolvePath(PlacementFixture f, double[][] points, long? from = null, long? to = null) {
        var intent = JObject.Parse(f.Intent());
        var trunk = (JObject)intent["trunk"]!;
        foreach (var name in new[] { "from", "to", "elevationFt" }) trunk.Remove(name);
        trunk["path"] = JObject.FromObject(new { points, from, to });
        return PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, f.Level.Id.Value().ToString(), PlacementBuildMode.Manual, IntentJson: intent.ToString()));
    }

    private static XYZ At(double[] p) => new(p[0], p[1], p[2]);

    private static Line[] Legs(double[][] points) => points.Zip(points.Skip(1), (a, b) => Line.CreateBound(At(a), At(b))).ToArray();

    private static void AssertDraftedOn(PlacementFixture f, double[][] points) {
        var drafted = f.Placeholders.OrderBy(Index).Select(LineOf).ToArray();
        var legs = Legs(points);
        Assert.That(drafted, Has.Length.EqualTo(legs.Length));
        for (var i = 0; i < legs.Length; i++)
            foreach (var end in new[] { 0, 1 })
                Assert.That(drafted[i].GetEndPoint(end).DistanceTo(legs[i].GetEndPoint(end)), Is.LessThan(1e-9), $"leg {i} end {end}");
    }

    private static long RealDuct(PlacementFixture f, XYZ from, XYZ to) {
        var type = long.Parse((string)JObject.Parse(f.Intent())["trunk"]!["ductType"]!);
        var system = new FilteredElementCollector(f.Doc).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>()
            .First(t => t.SystemClassification == MEPSystemClassification.SupplyAir);
        long id = 0;
        f.Edit(() => {
            var duct = Duct.Create(f.Doc, system.Id, type.ToElementId(), f.Level.Id, from, to);
            Assert.That(duct.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(1d), Is.True);
            Assert.That(duct.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM).Set(8d / 12), Is.True);
            id = duct.Id.Value();
        });
        return id;
    }

    private static Action<string> PlantLookalike(PlacementFixture f, out string uid) {
        Duct? made = null;
        f.Edit(() => made = f.ManualPlaceholder(new XYZ(-5, -18, f.Z), new XYZ(5, -18, f.Z)));
        var id = uid = made!.UniqueId;
        var line = $"{LineOf(made).GetEndPoint(0)} -> {LineOf(made).GetEndPoint(1)}";
        return step => {
            var e = f.Doc.GetElement(id) as Duct;
            Assert.That(e, Is.Not.Null, $"{step} deleted unrelated lookalike placeholder");
            Assert.That(e!.IsPlaceholder, Is.True, $"{step} converted unrelated lookalike placeholder");
            Assert.That(Tag(e), Is.EqualTo(DraftTag), $"{step} retagged unrelated lookalike placeholder");
            Assert.That($"{LineOf(e).GetEndPoint(0)} -> {LineOf(e).GetEndPoint(1)}", Is.EqualTo(line), $"{step} moved unrelated lookalike placeholder");
        };
    }

    private static long PlaceSideFacing(PlacementFixture f, UIApplication ui, BuiltInCategory category, double x, double y) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, category, "PlacementSidePort");
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Side port")) {
                tx.Start();
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(-0.5, -0.5, 0), new(0.5, -0.5, 0), new(0.5, 0.5, 0), new(-0.5, 0.5, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, 1.0);
                family.Regenerate();
                var face = box.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>()
                    .SelectMany(s => s.Faces.OfType<PlanarFace>()).Single(p => p.FaceNormal.X > 0.99);
                var duct = ConnectorElement.CreateDuctConnector(family, DuctSystemType.SupplyAir, ConnectorProfileType.Round, face.Reference);
                duct.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER).Set(8d / 12);
                duct.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM).Set((int)FlowDirectionType.In);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(f.Doc, new DefaultFamilyLoadOptions());
        } finally { family.Close(false); }

        long id = 0;
        var at = new XYZ(x, y, f.Z);
        f.Edit(() => {
            var symbol = (FamilySymbol)f.Doc.GetElement(loaded.GetFamilySymbolIds().Single());
            if (!symbol.IsActive) symbol.Activate();
            var fi = f.Doc.Create.NewFamilyInstance(at, symbol, f.Level, StructuralType.NonStructural);
            f.Doc.Regenerate();
            id = fi.Id.Value();
            ElementTransformUtils.MoveElement(f.Doc, fi.Id, at - f.Port(id).Origin);
        });
        return id;
    }
}
