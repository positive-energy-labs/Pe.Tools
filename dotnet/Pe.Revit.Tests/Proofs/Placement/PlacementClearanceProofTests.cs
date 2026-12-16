using Autodesk.Revit.DB.Plumbing;
using Pe.Revit.Placement;
using Pe.Shared.RevitData.Space;
using Pe.Space.Routing;
using Pe.Shared.HostContracts.Scripting;
using System.IO;
using static Pe.Revit.Tests.PlacementFixture;

namespace Pe.Revit.Tests;

/// <summary>
///     Space cutover (J7): Pe.Space alone decides clearance for Solve, verbs drafts and the converted route. Each
///     proof places the obstacle in the model and reads the verdict, the refusal and the surviving geometry back
///     from the model; nothing is asserted from a Placement-owned clash list.
/// </summary>
public sealed class PlacementClearanceProofTests {
    // An obstacle that arrives after the solve and sits on the dragged trunk must refuse Commit; the drag stays.
    [Test]
    public void A_late_obstacle_on_a_dragged_trunk_refuses_Commit_and_retains_the_draft(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        f.Edit(() => ElementTransformUtils.MoveElements(f.Doc, f.Placeholders.Select(d => d.Id).ToList(), new XYZ(0, 3, 0)));
        Pipe? pipe = null;
        f.Edit(() => pipe = f.CrossPipe(3, f.Z));
        var before = f.Snapshot();
        var result = f.Script("""try { WriteLine(placer.Commit()); } catch (PlacementRefusedException ex) { WriteLine("caught: " + ex.Message); }""");
        CaughtCleanly(result);
        Assert.That(result.Output, Does.Contain("caught: COMMIT REFUSED").And.Contain("BLOCKED").And.Contain(pipe!.Id.Value().ToString()));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the dragged draft survives the refused conversion");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty, "zero partial fittings");
        f.Edit(() => f.Doc.Delete(pipe!.Id));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        Assert.That(f.Real.Select(d => LineOf(d).GetEndPoint(0).Y), Is.All.EqualTo(3).Within(1e-5), "the drag, not the solve, was built");
    }

    // Two straight sweeps miss the outer quadrant of a corner; Space reserves the whole bend box and the real elbow
    // Revit builds there must lie inside it.
    [Test]
    public void The_reserved_bend_box_blocks_a_corner_obstacle_and_covers_the_real_elbow(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        Pipe? riser = null;
        f.Edit(() => riser = f.RiserPipe(11.2, -1.2, f.Z - 3, f.Z + 3));
        var draft = f.Write(() => f.Verbs().StartAt(0, 0).Toward(10, 0).Toward(10, 10).Commit());
        Assert.That(draft, Does.Contain("BLOCKED: Bend").And.Contain(riser!.Id.Value().ToString()));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("COMMIT REFUSED").And.Contain("BLOCKED"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Fittings, Is.Empty);
        f.Edit(() => f.Doc.Delete(riser.Id));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED.").And.Not.Contain("reserved bend envelope"));
        var elbow = f.Fittings.Single(e => Tag(e) == DraftTag);
        var box = elbow.get_BoundingBox(null);
        Console.WriteLine($"[elbow] {elbow.Id.Value()} {box.Min} -> {box.Max}");
        // The 1 ft wide runs reserve x <= 10 (along X) and y >= 0 (along Y) at the corner. The elbow's outer
        // quadrant, x > 10 and y < 0, lies in neither, so only the bend box could have checked it.
        Assert.That(box.Max.X > 10 + 1e-3 && box.Min.Y < -1e-3, Is.True,
            "the elbow reaches the outer quadrant both straight runs miss");
    }

    [Test]
    public void Each_branch_joins_its_own_trunk_tap_through_real_connectors(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var near = f.Terminal(10);
        var far = f.Terminal(15);
        var report = f.Solve(f.Intent(terminals: [near, far]));
        Assert.That(report, Does.Not.Contain("BLOCKED").And.Not.Contain("UNKNOWN"));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        var taps = new[] { f.CheckBranch(near, 10), f.CheckBranch(far, 15) };
        Assert.That(taps.Distinct().Count(), Is.EqualTo(2), "each branch has its own takeoff");
    }

    // Two terminals past the trunk end clamp to one tap point (H2). A sibling is a planned body, never self: the
    // second branch meets the first at its trunk face, so Solve refuses it and Commit refuses the incomplete draft.
    [Test]
    public void Sibling_branches_that_share_one_tap_are_never_both_clear(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var near = f.Terminal(25);
        var far = f.Terminal(30);
        var report = f.Solve(f.Intent(terminals: [near, far]));
        Assert.That(report, Does.Contain($"BRANCH {near} CLEAR"));
        Assert.That(report, Does.Contain($"BRANCH {far} REFUSED").And.Contain("an earlier branch"));
        Assert.That(report, Does.Not.Contain($"BRANCH {far} CLEAR"));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("Incomplete draft"));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty, "zero fittings");
    }

    // A connect=false end stops short of its terminal and is checked where it is, with its terminal exempt, only while
    // it still sits on the terminal's outward axis (H4). Dragged down through the terminal (inside the one exempt
    // body), the end is unchecked: Commit refuses.
    [Test]
    public void A_near_connect_end_dragged_through_its_terminal_refuses_Commit(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal();
        f.Solve(f.Intent(terminals: [id], connect: false));
        var last = f.Placeholders.Where(d => Mark(d)!.StartsWith($"{id}#")).OrderBy(Index).Last();
        var line = LineOf(last);
        var port = f.Port(id).Origin;
        Assert.That(line.GetEndPoint(1).Z, Is.GreaterThan(port.Z).And.LessThan(port.Z + 0.2), "the draft stops short above the port");
        f.Edit(() => ((LocationCurve)last.Location).Curve =
            Line.CreateBound(line.GetEndPoint(0), new XYZ(port.X, port.Y, f.Level.ProjectElevation + 3)));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("COMMIT REFUSED").And.Contain($"{id} UNKNOWN")
            .And.Contain("dragged end no longer meets its terminal"));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the dragged draft is retained");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings, Is.Empty, "zero fittings");
        Assert.That(f.Port(id).IsConnected, Is.False);
    }

    // The retired filename heuristic read only pipes from a link named "Plumbing". A wall in that link, rotated and
    // moved into the trunk's path by the link instance, is still an obstacle in host coordinates.
    [Test]
    public void A_wall_in_a_misleadingly_named_transformed_link_is_an_obstacle(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var path = Path.Combine(f.DirectoryPath, "Plumbing-Fixtures.rvt");
        var linked = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        string wall;
        try {
            using (var tx = new Transaction(linked, "Wall along X")) {
                tx.Start();
                var level = new FilteredElementCollector(linked).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First();
                var type = new FilteredElementCollector(linked).OfClass(typeof(WallType)).Cast<WallType>().First(t => t.Kind == WallKind.Basic);
                wall = Wall.Create(linked, Line.CreateBound(new XYZ(-6, 0, level.Elevation), new XYZ(6, 0, level.Elevation)),
                    type.Id, level.Id, 30, 0, false, false).UniqueId;
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            linked.SaveAs(path);
        } finally { linked.Close(false); }
        var link = "";
        f.Edit(() => {
            using var options = new RevitLinkOptions(false);
            using var model = ModelPathUtils.ConvertUserVisiblePathToModelPath(path);
            var instance = RevitLinkInstance.Create(f.Doc, RevitLinkType.Create(f.Doc, model, options).ElementId);
            link = instance.UniqueId;
            ElementTransformUtils.RotateElement(f.Doc, instance.Id, Line.CreateBound(XYZ.Zero, XYZ.BasisZ), Math.PI / 2);
            ElementTransformUtils.MoveElement(f.Doc, instance.Id, new XYZ(10, 0, 0));
        });
        var straight = f.Write(() => f.Verbs().StartAt(0, 0).Toward(20, 0).Commit());
        Assert.That(straight, Does.Not.Contain("| CLEAR"), "a straight run through the linked wall is never clear");
        Assert.That(straight, Does.Contain("| BLOCKED").And.Contain($"blocker link {link} element {wall}"),
            "the linked wall itself blocks, never a coverage-wide UNKNOWN");
        var before = f.Snapshot();
        Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(f.Snapshot(), Is.EqualTo(before));
        Assert.That(f.Real, Is.Empty);
    }

    // Keep graduates the run out of the draft: the next solve must treat it as an existing duct.
    [Test]
    public void A_kept_run_is_an_obstacle_for_the_next_route(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        f.Solve(f.Intent());
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        f.Write(f.Placer.Keep);
        var kept = f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single();
        var straight = f.Write(() => f.Verbs().StartAt(10, -6).Toward(10, 6).Commit());
        Assert.That(straight, Does.Contain("BLOCKED").And.Contain(kept.Id.Value().ToString()));
        var report = f.Solve(f.Intent(name: "crossing", from: [10d, -6d], to: [10d, 6d]));
        Assert.That(report, Does.Contain("TRUNK CLEAR"));
        var box = kept.get_BoundingBox(null);
        Assert.That(f.Placeholders.Where(d => Crosses(LineOf(d), box)).Select(d => d.UniqueId), Is.Empty,
            "the new draft detours around the kept run");
        Assert.That(f.Ducts(BuiltInCategory.OST_DuctCurves, KeptTag).Single().UniqueId, Is.EqualTo(kept.UniqueId));
    }

    // B5: a connected leg is swept to its connector with only its own terminal exempt. A thin body inside the duct's
    // section, 0.003-0.007 ft off the terminal face, blocks Commit (rolled back to the exact draft) and the search.
    [Test]
    public void A_thin_body_on_a_connected_terminal_face_blocks_Commit_and_Solve(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal();
        var port = f.Port(id).Origin;
        Assert.That(f.Solve(f.Intent(terminals: [id])), Does.Contain($"BRANCH {id} CLEAR"));
        DirectShape? sliver = null;
        f.Edit(() => sliver = f.Box(new XYZ(port.X - 0.1, port.Y - 0.1, port.Z + 0.003), new XYZ(port.X + 0.1, port.Y + 0.1, port.Z + 0.007)));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("COMMIT REFUSED").And.Contain($"{id} BLOCKED")
            .And.Contain(sliver!.Id.Value().ToString()));
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the draft's exact members survive the refused conversion");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings.Where(e => Tag(e) == DraftTag), Is.Empty, "zero partial fittings");
        Assert.That(f.Port(id).IsConnected, Is.False);
        var report = f.Solve(f.Intent(terminals: [id]));
        Assert.That(report, Does.Contain($"BRANCH {id} REFUSED").And.Not.Contain($"BRANCH {id} CLEAR"));
        f.Edit(() => f.Doc.Delete(sliver.Id));
        Assert.That(f.Solve(f.Intent(terminals: [id])), Does.Contain($"BRANCH {id} CLEAR"));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."), "the terminal is exempt for its own leg");
        Assert.That(Peer(f.Port(id)).Owner, Is.Not.Null);
    }

    // B5: every converted fitting must lie in verified space. A body clear of both straight runs' reserved envelopes
    // plus clearance, but inside the clearance of the real takeoff Revit builds, refuses Commit and rolls back.
    // The stock Mechanical-Default takeoff lies inside its runs' envelopes plus clearance, so the proof reloads that
    // takeoff family with a real collar 0.5 ft past every face (3x the 2 in clearance, far inside the corridor):
    // ConvertDuctPlaceholders then builds a takeoff that genuinely protrudes, and only Clearance.Fittings can see it.
    [Test]
    public void A_body_only_the_converted_takeoff_reaches_refuses_Commit(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal();
        var intent = f.Intent(terminals: [id]);
        f.Solve(intent);
        var record = f.Record!;
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
        var tap = (FamilyInstance)f.Doc.GetElement(f.CheckBranch(id, 10));
        var stock = tap.get_BoundingBox(null);
        Console.WriteLine($"[tap] {tap.Id.Value()} '{tap.Symbol.FamilyName}:{tap.Name}' stock {stock.Min} -> {stock.Max}");
        f.Collar(tap.Symbol.Family, 0.5);
        var bounds = f.Doc.GetElement(tap.Id).get_BoundingBox(null);
        Console.WriteLine($"[tap] collared {bounds.Min} -> {bounds.Max}");
        Assert.That(bounds.Max.Z, Is.GreaterThanOrEqualTo(stock.Max.Z + 0.5 - 1e-6), "the reloaded takeoff carries its collar");
        var clearance = record.ClearanceIn / 12;
        var probe = Probe(bounds, Envelopes(record, clearance), clearance);
        Assert.That(probe, Is.Not.Null, "the collared takeoff protrudes past its runs' envelopes plus clearance");
        var at = probe!.Value;
        f.Solve(intent);
        Assert.That(f.Real, Is.Empty, "the unkept increment was replaced");
        DirectShape? body = null;
        f.Edit(() => body = f.Box(at.Min, at.Max));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("COMMIT REFUSED").And.Contain("BLOCKED: fitting")
            .And.Contain(body!.Id.Value().ToString()));
        Assert.That(refused.Message, Does.Not.Contain($"{id} BLOCKED").And.Not.Contain("trunk BLOCKED"),
            "both straight runs alone read clear");
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the draft's exact members survive the refused conversion");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings.Where(e => Tag(e) == DraftTag), Is.Empty, "zero partial fittings");
        Assert.That(f.Port(id).IsConnected, Is.False);
        f.Edit(() => f.Doc.Delete(body.Id));
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."));
    }

    // B5 (mk-cut-b5-final): a branch's own terminal is an obstacle for every run, bend and fitting except its final
    // approach. A 4 ft terminal stands through the trunk's elevation with its connector 2 ft above the trunk, facing up,
    // so Solve detours up and over it. Dragged so its first run passes through the terminal's lower body before rising
    // and coming back down onto the same connector, the branch refuses Commit naming the terminal and restores the
    // exact draft; dragged back onto the solved detour, it commits and connects.
    [Test]
    public void A_branch_dragged_through_its_own_tall_terminal_refuses_Commit(UIApplication ui) {
        using var f = new PlacementFixture(ui);
        var id = f.Terminal(heightFt: 4, topFt: 2);
        var port = f.Port(id).Origin;
        Assert.That(f.Solve(f.Intent(terminals: [id])), Does.Contain($"BRANCH {id} CLEAR"));
        var branch = f.Placeholders.Where(d => Mark(d)!.StartsWith($"{id}#")).OrderBy(Index).ToArray();
        Assert.That(branch, Has.Length.EqualTo(4), "off the trunk face, up, over the terminal and down onto it");
        // A refused Commit rolls back the conversion that deleted the placeholders, and Revit invalidates every CLR
        // handle to them across that undo. Hold only ids and plain endpoints; Drag resolves the restored placeholders
        // by those exact ids, which also proves the rollback restored the same elements.
        var branchIds = branch.Select(d => d.Id).ToArray();
        var solved = branch.Select(LineOf).Select(l => (A: l.GetEndPoint(0), B: l.GetEndPoint(1))).ToArray();
        Assert.That(solved[^1].B.DistanceTo(port), Is.LessThan(1e-6), "the draft lands on the connector");
        var start = solved[0].A;
        var over = solved[^1].A.Z;
        Assert.That(over, Is.GreaterThan(port.Z), "the solved route comes down onto the connector");
        // Through the lower body at the trunk's elevation (the terminal spans Z - 2 to Z + 2), past it, back over it.
        XYZ[] crossing = [start, new(start.X, port.Y + 4, start.Z), new(start.X, port.Y + 4, over), solved[^1].A, port];
        void Drag(Func<int, (XYZ A, XYZ B)> line) => f.Edit(() => {
            for (var i = 0; i < branchIds.Length; i++)
                ((LocationCurve)f.Doc.GetElement(branchIds[i]).Location).Curve = Line.CreateBound(line(i).A, line(i).B);
        });
        Drag(i => (crossing[i], crossing[i + 1]));
        var before = f.Snapshot();
        var refused = Assert.Throws<PlacementRefusedException>(() => f.Write(f.Placer.Commit));
        Assert.That(refused!.Message, Does.StartWith("COMMIT REFUSED").And.Contain($"{id} BLOCKED")
            .And.Contain("blocker").And.Contain($" {id} '"), "the terminal itself is the named blocker");
        Assert.That(f.Snapshot(), Is.EqualTo(before), "the dragged draft's exact members survive the refused conversion");
        Assert.That(f.Real, Is.Empty);
        Assert.That(f.Fittings.Where(e => Tag(e) == DraftTag), Is.Empty, "zero partial fittings");
        Assert.That(f.Port(id).IsConnected, Is.False);
        Drag(i => solved[i]);
        Assert.That(f.Write(f.Placer.Commit), Does.Contain("COMMITTED."), "the terminal is exempt on its final approach");
        Assert.That(Peer(f.Port(id)).Owner, Is.Not.Null);
    }

    // Every run and bend body Space reserves for the solved chains, from the trunk centreline (a superset of what
    // Commit verifies, so a probe outside these plus clearance is outside every verified run's reach).
    private static List<double[]> Envelopes(SolveDto record, double clearance) => record.Paths.SelectMany(p => {
        var points = Draft.Polyline(p);
        var (w, h) = Clearance.Size(p);
        var request = new RouteRequest(CorridorRouter.Around(points, Math.Max(w, h), clearance, 0.5),
            Clearance.Free(points[0], Clearance.Axis(points[0], points[1])),
            Clearance.Free(points[^1], Clearance.Axis(points[^1], points[^2])), w, h, clearance, 0.5, 1);
        return new CorridorRouter(request).Envelope(points).Select(b => b.Box);
    }).ToList();

    // A 0.01 ft cube just outside one face of the fitting, inside its clearance, and more than clearance plus a
    // margin from every run and bend body; null when the fitting does not protrude far enough for one to exist.
    private static (XYZ Min, XYZ Max)? Probe(BoundingBoxXYZ fitting, List<double[]> envelopes, double clearance) {
        double[] min = [fitting.Min.X, fitting.Min.Y, fitting.Min.Z], max = [fitting.Max.X, fitting.Max.Y, fitting.Max.Z];
        double[] fractions = [0.5, 0.25, 0.75, 0.1, 0.9, 0.02, 0.98];
        const double half = 0.005, margin = 0.01;
        foreach (var axis in new[] { 2, 0, 1 })
        foreach (var sign in new[] { 1, -1 })
        foreach (var fu in fractions)
        foreach (var fv in fractions) {
            int u = (axis + 1) % 3, v = (axis + 2) % 3;
            var c = new double[3];
            c[axis] = (sign > 0 ? max[axis] : min[axis]) + sign * (clearance - 2 * half);
            c[u] = min[u] + fu * (max[u] - min[u]);
            c[v] = min[v] + fv * (max[v] - min[v]);
            if (envelopes.Any(b => Enumerable.Range(0, 3).All(k =>
                    c[k] + half > b[k] - clearance - margin && c[k] - half < b[k + 3] + clearance + margin)))
                continue;
            Console.WriteLine($"[probe] axis {axis} sign {sign} at ({c[0]}, {c[1]}, {c[2]})");
            return (new XYZ(c[0] - half, c[1] - half, c[2] - half), new XYZ(c[0] + half, c[1] + half, c[2] + half));
        }
        return null;
    }

    private static bool Crosses(Line line, BoundingBoxXYZ box) => Enumerable.Range(0, 401)
        .Select(i => line.Evaluate(i / 400d, true))
        .Any(p => p.X > box.Min.X && p.X < box.Max.X && p.Y > box.Min.Y && p.Y < box.Max.Y && p.Z > box.Min.Z && p.Z < box.Max.Z);
}
