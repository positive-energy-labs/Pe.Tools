using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;
using Pe.App.Host;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Placement;
using Pe.Shared.RevitData.Placement;
using System.IO;
using static Pe.Revit.Tests.PlacementFixture;

namespace Pe.Revit.Tests;

/// <summary>
///     J11 Revit-backed placement build proofs (Settled Decision #1, FE #3 lookalike preservation,
///     FE #4 terminal loop-back guard, live target recheck, Keep, and Save+Reopen).
///     Runs through the single native bridge owner (<see cref="PlacementBuildOps.Execute" /> ->
///     <see cref="DuctPlacer.ExecuteBuild" />).
/// </summary>
public sealed class PlacementBuildProofTests {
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
            ExpectedDocumentKey: PeDocumentIdentity.KeyOf(f.Doc).Value,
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
            ExpectedDocumentKey: PeDocumentIdentity.KeyOf(f.Doc).Value,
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

        // Drag branch start off trunk so takeoff joint fails during conversion.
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

        // Route the first run straight back through the connected terminal body before rising and coming back down onto it.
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

        // Also prove VerbRoute.BranchTo never flips a side-facing terminal's outward normal into its body.
        var sideTerminalId = PlaceSideFacingTerminal(f, ui, x: 10, y: 10);
        var sidePort = f.Port(sideTerminalId);
        Assert.That(sidePort.CoordinateSystem.BasisZ.X, Is.GreaterThan(0.99), "connector faces +X");
        // Trunk runs behind the terminal at x = 0..4 (on the -X side).
        var preview = f.Write(() => f.Verbs().StartAt(2, 0).Toward(2, 20).BranchTo(sideTerminalId, stubFt: 1.5).Commit());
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
            var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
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

            // Inject late blocker -> refuse cleanly -> remove blocker -> convert manually.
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

        // Reopen saved document and prove kept elements + terminal connection survive intact.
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

    // own-cut-astra-keep-stamps: Keep proves the converted increment before it releases ownership. Each tamper between
    // Convert and Keep refuses Keep, rolls its unit back and leaves the increment recorded, untagged and replaceable.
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
            // The record's holder is its first member by UniqueId (DraftIdentity.Record); delete another one.
            var nonHolder = DraftIdentity.Members(f.Doc).OrderBy(e => e.UniqueId, StringComparer.Ordinal).Skip(1).First();
            f.Doc.Delete(nonHolder.Id);
        }));

    private static void KeepRefusesAfterTamper(UIApplication ui, PlacementFailureKind expected, Action<PlacementFixture> tamper) =>
        KeepRefusesAfterTamper(ui, expected, (f, _) => tamper(f));

    private static void KeepRefusesAfterTamper(UIApplication ui, PlacementFailureKind expected, Action<PlacementFixture, long> tamper) {
        using var f = new PlacementFixture(ui);
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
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

    // owner-preland-1: a replacing call never deletes a converted, unkept increment the designer edited. It refuses
    // draft-edited naming the member, deletes nothing and leaves the record; an unchanged increment stays replaceable.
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

    // preland-astra-01 #4: designer metadata and a same-size duct type swap are edits a replacing call never deletes.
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

    // preland-astra-01 #2: rehearse A, drag a placeholder (same generation), convert without citing the run, then Keep
    // citing A refuses: the increment records the placeholder content it was converted from, and it is not A.
    [Test]
    public void Keep_citing_a_rehearsed_draft_keeps_only_an_increment_converted_from_that_draft(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
        var levelKey = f.Level.Id.Value().ToString();
        var solved = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Solve, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent(), ExpectedDocumentKey: docKey));
        Assert.That(solved.State, Is.EqualTo(PlacementBuildState.Drafted), solved.Report);
        var rehearsed = DuctPlacer.CurrentDraft(f.Doc)!;   // what a convert-the-current-draft rehearsal records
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

        // The lineage it does record (read across conversion and commit) is what Keep binds.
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
        // preland-astra-01 #3: the pinned replacement names the draft it checked apart from the one it made.
        Assert.That(replaced.CheckedGeneration, Is.EqualTo(converted.Generation));
        Assert.That(replaced.Generation, Is.Not.EqualTo(converted.Generation));
        Assert.That(converted.PlacedUniqueIds.Select(u => f.Doc.GetElement(u)), Is.All.Null, "the unchanged increment was replaced");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Placeholders, Is.Not.Empty);
    }

    [Test]
    public void A_solve_with_an_intent_still_binds_its_pinned_generation(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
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

    /// <summary>Solve and manually convert a lone trunk (one converted duct, no branch) through the build owner.</summary>
    private static (string DocKey, string LevelKey, PlacementBuildOutcome Converted) ConvertTrunk(PlacementFixture f) {
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;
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

    /// <summary>Convert, let the designer edit one converted duct (the edit returns how to read it back), then run a
    /// replacing call: it refuses draft-edited naming that duct, the model is untouched and the edit stands.</summary>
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
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;

        // (1) Existing draft + late blocker -> automatic mode refuses with zero residue and retains draft + lookalike.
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

        // (2) Remove blocker -> automatic mode atomically converts AND keeps, preserving lookalike.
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

        // Keep refuses an unconverted draft without changing any tag.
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

        // F1: Manual Convert refuses non-empty IntentJson before opening any transaction.
        var manualWithIntent = PlacementBuildOps.Execute(f.Doc, new PlacementBuildRequest(
            PlacementBuildAction.Convert, levelKey, PlacementBuildMode.Manual, IntentJson: f.Intent()));
        Assert.That(manualWithIntent.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(manualWithIntent.FailureKind, Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(manualWithIntent.Reason, Does.Contain("Manual conversion"));
        Assert.That(f.Snapshot(), Is.EqualTo(beforeKeep));

        // F2: ExpectedTerminalIds=[termA] against a draft targeting termB refuses pre-transaction as TargetInvalid.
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
        var docKey = PeDocumentIdentity.KeyOf(f.Doc).Value;

        // Fresh automatic build with a blocker in the corridor and no prior draft: must roll back completely
        // (zero placeholders, zero ducts, zero fittings, Generation == null, DraftRetained == false, lookalike untouched).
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

        // Remove blocker -> fresh automatic build atomically solves, converts, and keeps while preserving lookalike.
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

    private static long PlaceSideFacingTerminal(PlacementFixture f, UIApplication ui, double x, double y) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_DuctTerminal, "PlacementSideTerminal");
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Side port air terminal")) {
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
