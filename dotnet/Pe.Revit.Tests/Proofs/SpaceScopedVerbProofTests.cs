using System.IO;
using Newtonsoft.Json;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests;

public sealed class SpaceScopedVerbProofTests {
    [Test]
    public void ScopedVerbsAnswerAsTheWholeModelAndReadOnlyTheirQuestion(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            long under, over;
            using (var transaction = new Transaction(doc, "Scoped verb shapes")) {
                _ = transaction.Start();
                under = Shape(doc, 0, 0, 0).Id.Value();
                over = Shape(doc, 0, 0, 10).Id.Value();
                _ = Shape(doc, 500, 500, 0);
                _ = transaction.Commit();
            }
            var whole = SpaceWorld.Prepare(doc);
            Assert.That(whole.Partitions[0].Prims.Length, Is.EqualTo(3));

            // A 1 x 0.5 ft profile 1 ft over the lower block: NEAR inside a 1.5 ft clearance.
            XYZ[] line = [new(-2, 0.5, 2.25), new(3, 0.5, 2.25)];
            var sweep = Verbs.Sweep(doc, line, 1, 0.5, 1.5);
            // The profile lies over a flat face, so every point of the overlap is equally close and which one is reported depends on BVH
            // traversal order, which a scoped read (fewer triangles, a different tree) may legitimately change (attached run 2026-10-31:
            // (1,1,1) whole against (1,0,1) scoped). Verdict, gap and nearest element must agree; the point must be at the shared gap.
            var wholeSweep = Verbs.Sweep(whole, line, 1, 0.5, 1.5);
            Assert.That(Json(sweep.Segments.Select(s => new { s.Index, s.Verdict, s.MinGapFt, s.Nearest })),
                Is.EqualTo(Json(wholeSweep.Segments.Select(s => new { s.Index, s.Verdict, s.MinGapFt, s.Nearest }))));
            Assert.That(sweep.Segments.Single().ClosestPoint![2], Is.EqualTo(wholeSweep.Segments.Single().ClosestPoint![2]).Within(1e-9));
            Assert.That(sweep.Segments.Single().Verdict, Is.EqualTo("NEAR"));
            Assert.That(sweep.Segments.Single().Nearest!.ElementId, Is.EqualTo(under));
            Assert.That(sweep.Evidence.Acquisition.Count, Is.EqualTo(1), "Only the lower block lies within the sweep's reach.");

            var at = new XYZ(0.5, 0.5, 5);
            var probe = Verbs.Probe(doc, at);
            Assert.That(Json(new[] { probe.Floor, probe.Ceiling }), Is.EqualTo(Json(new[] { Verbs.Probe(whole, at).Floor, Verbs.Probe(whole, at).Ceiling })));
            Assert.That((probe.Floor!.Handle.ElementId, probe.Ceiling!.Handle.ElementId), Is.EqualTo((under, over)));
            Assert.That(probe.Evidence.Acquisition.Count, Is.EqualTo(2), "The far block is never loaded.");

            var clip = new Aabb(-5, -5, 0, 5, 5, 0);
            var slice = Verbs.Slice(doc, 0.25, 0.75, xyClip: clip);
            Assert.That(Json(slice.Elements), Is.EqualTo(Json(Verbs.Slice(whole, 0.25, 0.75, xyClip: clip).Elements)));
            Assert.That(slice.Elements.Select(e => e.Handle.ElementId), Is.EqualTo(new[] { under }));

            var scoped = SpaceWorld.Prepare(doc, Verbs.ProbeScope(clip, 5));
            Assert.Throws<ArgumentException>(() => Verbs.Probe(scoped, new XYZ(500.5, 500.5, 5)),
                "A question outside the read scope must refuse, never answer from geometry it never loaded.");
            Assert.Throws<ArgumentException>(() => Verbs.Slice(scoped, 0.25, 0.75, new Filter(Kinds: [PrimKind.Curve2D]), clip),
                "A world read without CAD ribbons must refuse a Curve2D question.");
        } finally { doc.Close(false); }
    }

    [Test]
    public void SpaceRoutePinnedDetourCertifiesClearWaypointsAndRefusesBlockedObstacle(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape centerObstacle, blockedWaypointObstacle;
            using (var transaction = new Transaction(doc, "Space route detour obstacles")) {
                _ = transaction.Start();
                centerObstacle = Box(doc, 1019, 1013, 5, 2, 4, 4);
                blockedWaypointObstacle = Box(doc, 1019, 1007, 5, 2, 3, 4);
                _ = transaction.Commit();
            }

            var request = new RouteRequest(
                Corridor: [1000, 1000, 0.5, 1040, 1030, 14.5],
                From: new RoutePort([1004, 1015, 7], [1, 0, 0], 1),
                To: new RoutePort([1036, 1015, 7], [-1, 0, 0], 1),
                WidthFt: 1,
                HeightFt: 1,
                ClearanceFt: 0.25,
                CellFt: 0.5,
                MaxOptions: 1,
                Waypoints: [[1020, 1022, 7]]);

            var detour = Routing.Route(doc, request);
            Assert.That(detour.Refusal, Is.Null);
            Assert.That(detour.Certified, Has.Count.EqualTo(1), "A clear pinned detour around real Revit solids must certify.");
            var path = detour.Certified.Single();
            Assert.That(path.Verdict, Is.EqualTo(RouteVerdict.Clear));
            Assert.That(path.Polyline.Any(p => Math.Abs(p[1] - 1022) < 1e-6), Is.True, "Certified detour must pass through the pinned waypoint.");
            Assert.That(detour.Evidence.SearchedRegion, Is.Not.Null);
            Assert.That(detour.Evidence.SearchedRegion!.Omissions, Is.Empty);

            var checkedDetour = Routing.Route(doc, request with { CheckPolyline = path.Polyline });
            Assert.That(checkedDetour.Certified, Has.Count.EqualTo(1));
            Assert.That(checkedDetour.Evidence.Reused, Is.True, "Checking an edit on the same corridor and revision reuses the searched region.");

            var blockedStraight = Routing.Route(doc, request with {
                Waypoints = null,
                CheckPolyline = [request.From.Point, request.To.Point]
            });
            Assert.That(blockedStraight.Certified, Is.Empty);
            Assert.That(blockedStraight.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
            Assert.That(blockedStraight.Advisory.Single().Obstacle?.SubjectUniqueId, Is.EqualTo(centerObstacle.UniqueId));

            var blockedWaypoint = Routing.Route(doc, request with { Waypoints = [[1020, 1008.5, 7]] });
            Assert.That(blockedWaypoint.Certified, Is.Empty, "A pinned waypoint inside a real obstacle must never certify.");
            Assert.That(blockedWaypoint.Advisory.All(o => o.Verdict != RouteVerdict.Clear), Is.True);
            Assert.That(blockedWaypoint.Advisory.Count > 0 || !string.IsNullOrEmpty(blockedWaypoint.Refusal), Is.True);
            Assert.That(blockedWaypointObstacle.UniqueId, Is.Not.Empty);
        } finally { doc.Close(false); }
    }

    [Test]
    public void SpaceRouteRefusesFalseClearanceAcrossUnseenCornerAndUnloadedLink(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var linkPath = Path.Combine(Path.GetTempPath(), $"space-route-unloaded-{Guid.NewGuid():N}.rvt");
        var sourceDoc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var tx = new Transaction(sourceDoc, "Link obstacle")) {
                _ = tx.Start();
                _ = Box(sourceDoc, 1019, 1013, 5, 2, 4, 4);
                _ = tx.Commit();
            }
            sourceDoc.SaveAs(linkPath);
        } finally { sourceDoc.Close(false); }

        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            ElementId linkTypeId;
            using (var tx = new Transaction(doc, "Unseen corner and linked obstacle")) {
                _ = tx.Start();
                _ = Box(doc, 1025, 1013, 5, 2, 4, 4);
                using var options = new RevitLinkOptions(false);
                linkTypeId = RevitLinkType.Create(doc, ModelPathUtils.ConvertUserVisiblePathToModelPath(linkPath), options).ElementId;
                _ = RevitLinkInstance.Create(doc, linkTypeId);
                _ = tx.Commit();
            }

            var request = new RouteRequest(
                Corridor: [1000, 1000, 0.5, 1040, 1030, 14.5],
                From: new RoutePort([1004, 1015, 7], [1, 0, 0], 1),
                To: new RoutePort([1036, 1015, 7], [-1, 0, 0], 1),
                WidthFt: 1,
                HeightFt: 1,
                ClearanceFt: 0.25,
                CellFt: 0.5,
                MaxOptions: 1);

            // 1. Unseen corner: a world prepared only for the left half of the corridor cannot certify across the right half.
            var leftHalf = new Aabb(1000, 1000, 0.5, 1020, 1030, 14.5);
            var partialWorld = SpaceWorld.Prepare(doc, leftHalf);
            var unseen = Routing.Route(partialWorld, request);
            Assert.That(unseen.Certified, Is.Empty, "A partial world must refuse clearance across an unseen corner.");
            Assert.That(unseen.Advisory.All(o => o.Verdict == RouteVerdict.Unknown && !string.IsNullOrEmpty(o.Reason)), Is.True);
            Assert.That(unseen.Advisory.Count > 0 || !string.IsNullOrEmpty(unseen.Refusal), Is.True);
            Assert.That(unseen.Evidence.SearchedRegion, Is.Not.Null);
            var askedFull = unseen.Evidence.SearchedRegion! with { Reach = new Aabb(1000, 1000, 0.5, 1040, 1030, 14.5) };
            Assert.That(unseen.Evidence.SearchedRegion.CoverageGap(askedFull), Is.EqualTo(RegionGap.OutsideReach));

            // 2. Unloaded link: missing link geometry must withhold clearance (UNKNOWN + SourceUnread omission).
            ((RevitLinkType)doc.GetElement(linkTypeId)).Unload(null);
            var unloaded = Routing.Route(doc, request);
            Assert.That(unloaded.Certified, Is.Empty, "An unloaded link must never certify clearance.");
            Assert.That(unloaded.Advisory.All(o => o.Verdict == RouteVerdict.Unknown && !string.IsNullOrEmpty(o.Reason)), Is.True);
            Assert.That(unloaded.Advisory.Count > 0 || !string.IsNullOrEmpty(unloaded.Refusal), Is.True);
            Assert.That(unloaded.Evidence.Coverage.Any(g => g.Reason == CoverageReason.SourceUnread), Is.True);
            Assert.That(unloaded.Evidence.SearchedRegion, Is.Not.Null);
            Assert.That(unloaded.Evidence.SearchedRegion!.Omissions.Any(o => o.Reason == CoverageReason.SourceUnread && o.Box is null), Is.True);

            var repeatUnloaded = Routing.Route(doc, request);
            Assert.That(repeatUnloaded.Certified, Is.Empty, "A repeated read with an unread link omission still refuses clearance.");
            Assert.That(repeatUnloaded.Evidence.Reused, Is.False, "An omitted region must not be reused as complete coverage.");
        } finally {
            doc.Close(false);
            if (File.Exists(linkPath)) File.Delete(linkPath);
        }
    }

    [Test]
    public void SharedAcquisitionReusesBetweenPictureAndVerbsAndReacquiresAfterEdit(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape obstacle;
            using (var tx = new Transaction(doc, "Shared acquisition obstacle")) {
                _ = tx.Start();
                obstacle = Box(doc, 1019, 1013, 5, 2, 4, 4);
                _ = tx.Commit();
            }

            var sceneBounds = new Aabb(995, 995, -2, 1045, 1035, 16);
            var sceneRequest = new SceneRequest(Bounds: sceneBounds, ContextRepresentation: SceneContextRepresentation.Meshes);
            using var bytes1 = new MemoryStream();
            var scene1 = Scene.Write(doc, sceneRequest, bytes1);
            Assert.That(scene1.Work.NativeGeometryCalls, Is.GreaterThan(0), "Initial cold picture reads Revit geometry.");
            Assert.That(scene1.Evidence.SearchedRegion, Is.Not.Null);

            using var bytes2 = new MemoryStream();
            var scene2 = Scene.Write(doc, sceneRequest, bytes2);
            Assert.That(scene2.Work.NativeGeometryCalls, Is.Zero, "Repeated picture on the same revision reuses session geometry.");
            Assert.That(scene2.Evidence.Reused, Is.True);
            Assert.That(bytes2.ToArray(), Is.EqualTo(bytes1.ToArray()));

            var corridorRequest = new RouteRequest(
                Corridor: [1000, 1000, 0.5, 1040, 1030, 14.5],
                From: new RoutePort([1004, 1015, 7], [1, 0, 0], 1),
                To: new RoutePort([1036, 1015, 7], [-1, 0, 0], 1),
                WidthFt: 1,
                HeightFt: 1,
                ClearanceFt: 0.25,
                CellFt: 0.5,
                MaxOptions: 1);

            var route1 = Routing.Route(doc, corridorRequest);
            Assert.That(route1.Certified, Has.Count.EqualTo(1));
            Assert.That(route1.Evidence.GeometryCost!.NewlyTessellatedCount, Is.Zero,
                "Route reuses source-local meshes already tessellated by the picture.");
            var revisionBeforeEdit = route1.Evidence.Revision!.Value;

            // Subsequent Route, Sweep, Slice, and in-reach Probe reuse route1's covering SearchedRegion.
            var route2 = Routing.Route(doc, corridorRequest with { Waypoints = [[1020, 1022, 7]] });
            Assert.That(route2.Certified, Has.Count.EqualTo(1));
            Assert.That(route2.Evidence.Reused, Is.True);
            Assert.That(route2.Evidence.GeometryCost!.PlannedCount, Is.Zero);

            var subset = SpaceWorld.Prepare(doc, new Aabb(1002, 1002, 1, 1010, 1010, 9));
            Assert.That(subset.Reused, Is.True);
            Assert.That(subset.SearchedRegion!.Reach, Is.EqualTo(subset.Scope));
            Assert.That(subset.Partitions.Single().Prims, Is.Empty);
            Assert.That(subset.BuiltUtc, Is.EqualTo(route1.Evidence.ObservedAt));

            var sweep = Verbs.Sweep(doc, [new XYZ(1018, 1015, 7), new XYZ(1022, 1015, 7)], 1, 1, 0.5);
            Assert.That(sweep.Evidence.Reused, Is.True);
            Assert.That(sweep.Evidence.GeometryCost!.PlannedCount, Is.Zero);
            Assert.That(sweep.Segments.Single().Verdict, Is.EqualTo("HIT"));
            Assert.That(sweep.Segments.Single().Nearest!.ElementId, Is.EqualTo(obstacle.Id.Value()));

            var slice = Verbs.Slice(doc, 6, 8, xyClip: new Aabb(1015, 1010, 0, 1025, 1020, 0));
            Assert.That(slice.Evidence.Reused, Is.True);
            Assert.That(slice.Elements.Select(e => e.Handle.ElementId), Does.Contain(obstacle.Id.Value()));

            var inReachProbe = Verbs.Probe(doc, new XYZ(1020, 1015, 11), maxDistanceFt: 3);
            Assert.That(inReachProbe.Evidence.Reused, Is.True);
            Assert.That(inReachProbe.Floor!.Handle.ElementId, Is.EqualTo(obstacle.Id.Value()));

            // A Probe reaching past the searched box (z = 2..22 vs 0.5..14.5) must acquire honestly, never reuse.
            var outOfReachProbe = Verbs.Probe(doc, new XYZ(1020, 1015, 12), maxDistanceFt: 10);
            Assert.That(outOfReachProbe.Evidence.Reused, Is.False);
            Assert.That(outOfReachProbe.Floor!.Handle.ElementId, Is.EqualTo(obstacle.Id.Value()));

            // Moving the obstacle advances the SDK revision; subsequent routing must re-acquire honestly and certify straight.
            using (var tx = new Transaction(doc, "Move obstacle out of straight path")) {
                _ = tx.Start();
                ElementTransformUtils.MoveElement(doc, obstacle.Id, new XYZ(0, 10, 0));
                _ = tx.Commit();
            }
            var revisionAfterEdit = PeDocumentIdentity.Observe(doc).Revision;
            Assert.That(revisionAfterEdit, Is.GreaterThan(revisionBeforeEdit));

            var routeAfter = Routing.Route(doc, corridorRequest);
            Assert.That(routeAfter.Evidence.Reused, Is.False, "An edit advancing the SDK revision invalidates prior region reuse.");
            Assert.That(routeAfter.Evidence.Revision, Is.EqualTo(revisionAfterEdit));
            Assert.That(routeAfter.Certified, Has.Count.EqualTo(1));
            Assert.That(routeAfter.Certified.Single().Polyline, Is.EqualTo(new[] { corridorRequest.From.Point, corridorRequest.To.Point }));

            var sweepAfter = Verbs.Sweep(doc, [new XYZ(1018, 1015, 7), new XYZ(1022, 1015, 7)], 1, 1, 0.5);
            Assert.That(sweepAfter.Evidence.Reused, Is.True, "A verb on the new revision reuses the newly acquired corridor.");
            Assert.That(sweepAfter.Segments.Single().Nearest, Is.Null);
        } finally { doc.Close(false); }
    }

    [Test]
    public void SpaceRouteRebasesOutsideReachAndNamesFamilyInstanceEntrant(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var familyDoc = RevitFamilyFixtureHarness.CreateFamilyDocument(uiApplication.Application, BuiltInCategory.OST_GenericModel, "Space entrant fixture");
        try {
            using (var tx = new Transaction(familyDoc, "Entrant solid")) {
                _ = tx.Start();
                using var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                var sketch = SketchPlane.Create(familyDoc, plane);
                var profile = new CurveArray();
                XYZ[] corners = [XYZ.Zero, new(2, 0, 0), new(2, 4, 0), new(0, 4, 0)];
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var profiles = new CurveArrArray();
                profiles.Append(profile);
                _ = familyDoc.FamilyCreate.NewExtrusion(true, profiles, sketch, 4);
                _ = tx.Commit();
            }

            var family = familyDoc.LoadFamily(doc);
            FamilySymbol symbol;
            using (var tx = new Transaction(doc, "Activate entrant symbol")) {
                _ = tx.Start();
                symbol = (FamilySymbol)doc.GetElement(family.GetFamilySymbolIds().First());
                symbol.Activate();
                doc.Regenerate();
                _ = tx.Commit();
            }

            var corridorRequest = new RouteRequest(
                Corridor: [1000, 1000, 0.5, 1040, 1030, 14.5],
                From: new RoutePort([1004, 1015, 7], [1, 0, 0], 1),
                To: new RoutePort([1036, 1015, 7], [-1, 0, 0], 1),
                WidthFt: 1,
                HeightFt: 1,
                ClearanceFt: 0.25,
                CellFt: 0.5,
                MaxOptions: 1);
            double[][] straight = [corridorRequest.From.Point, corridorRequest.To.Point];

            var initial = Routing.Route(doc, corridorRequest);
            Assert.That(initial.Certified, Has.Count.EqualTo(1));
            Assert.That(initial.Certified.Single().Polyline, Is.EqualTo(straight));
            Assert.That(initial.Evidence.Reused, Is.False);
            var basisBeforeOutside = PeDocumentIdentity.Observe(doc).ToWire();

            // 1. Unrelated edit outside Reach reuses the searched region without re-acquisition.
            using (var tx = new Transaction(doc, "Place family instance outside reach")) {
                _ = tx.Start();
                _ = doc.Create.NewFamilyInstance(new XYZ(2000, 2000, 0), symbol, Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                _ = tx.Commit();
            }
            var basisAfterOutside = PeDocumentIdentity.Observe(doc).ToWire();
            Assert.That(basisAfterOutside.Revision, Is.GreaterThan(basisBeforeOutside.Revision));

            var outsideRoute = Routing.Route(doc, corridorRequest);
            Assert.That(outsideRoute.Evidence.Reused, Is.True, "An edit outside Reach must reuse the searched region without re-acquisition.");
            Assert.That(outsideRoute.Evidence.GeometryCost!.PlannedCount, Is.Zero);
            Assert.That(outsideRoute.Evidence.GeometryCost.NewlyTessellatedCount, Is.Zero);
            Assert.That(outsideRoute.Certified.Single().Polyline, Is.EqualTo(straight));
            Assert.That(outsideRoute.Evidence.Rebase, Is.Not.Null);
            Assert.That(outsideRoute.Evidence.Rebase!.Kind, Is.EqualTo(RegionRebaseKind.OutsideReach));
            Assert.That(outsideRoute.Evidence.Rebase.Spans.Single().Span,
                Is.EqualTo(new DocumentChangeSpan(basisBeforeOutside, basisAfterOutside)));
            Assert.That(outsideRoute.Evidence.Rebase.Spans.Single().Span.After, Is.EqualTo(PeDocumentIdentity.Observe(doc).ToWire()));

            Assert.That(outsideRoute.Evidence.ObservedAt, Is.EqualTo(initial.Evidence.ObservedAt));
            var repeat = Routing.Route(doc, corridorRequest);
            Assert.That(repeat.Evidence.Rebase!.Spans, Is.EqualTo(outsideRoute.Evidence.Rebase.Spans));
            using (var tx = new Transaction(doc, "Second outside edit")) {
                tx.Start();
                _ = Box(doc, 2500, 2500, 0, 1, 1, 1);
                tx.Commit();
            }
            var again = Routing.Route(doc, corridorRequest);
            Assert.That(again.Evidence.Reused, Is.True);
            Assert.That(again.Evidence.ObservedAt, Is.EqualTo(initial.Evidence.ObservedAt));
            Assert.That(again.Evidence.Rebase!.Spans.Single().Span,
                Is.EqualTo(new DocumentChangeSpan(basisBeforeOutside, PeDocumentIdentity.Observe(doc).ToWire())));

            // 2. Placing a FamilyInstance inside the empty route names the new obstacle, cites the exact SDK span, and withdraws/detours.
            FamilyInstance entrant;
            using (var tx = new Transaction(doc, "Place family instance inside empty route")) {
                _ = tx.Start();
                entrant = doc.Create.NewFamilyInstance(new XYZ(1019, 1013, 5), symbol, Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
                _ = tx.Commit();
            }
            var basisAfterEntrant = PeDocumentIdentity.Observe(doc).ToWire();
            Assert.That(basisAfterEntrant.Revision, Is.GreaterThan(basisAfterOutside.Revision));

            var withdrawn = Routing.Route(doc, corridorRequest with { CheckPolyline = straight });
            Assert.That(withdrawn.Evidence.Reused, Is.False);
            Assert.That(withdrawn.Certified, Is.Empty, "An obstacle placed in an empty route must withdraw the straight path.");
            Assert.That(withdrawn.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
            Assert.That(withdrawn.Advisory.Single().Obstacle, Is.EqualTo(
                new SubjectExclusion(basisAfterEntrant.Key, new Pe.Shared.RevitData.Space.Placement(basisAfterEntrant.Key, null), entrant.UniqueId)));
            Assert.That(withdrawn.Evidence.Rebase, Is.Not.Null);
            Assert.That(withdrawn.Evidence.Rebase!.Kind, Is.EqualTo(RegionRebaseKind.Entrant));
            Assert.That(withdrawn.Evidence.Rebase.Entrants.Any(e => e.UniqueId == entrant.UniqueId && e.ElementId == entrant.Id.Value()), Is.True);
            Assert.That(withdrawn.Evidence.Rebase.Spans.Single().Span,
                Is.EqualTo(new DocumentChangeSpan(basisBeforeOutside, basisAfterEntrant)));
            Assert.That(withdrawn.Evidence.Rebase.Spans.Single().Span.After, Is.EqualTo(PeDocumentIdentity.Observe(doc).ToWire()));

            var detoured = Routing.Route(doc, corridorRequest);
            Assert.That(detoured.Evidence.Reused, Is.True);
            Assert.That(detoured.Certified, Has.Count.EqualTo(1));
            Assert.That(detoured.Certified.Single().Polyline.Length, Is.GreaterThan(2), "Route must detour around the newly placed FamilyInstance.");
        } finally {
            familyDoc.Close(false);
            doc.Close(false);
        }
    }

    private static string Json(object? value) => JsonConvert.SerializeObject(value);

    private static DirectShape Shape(Document document, double x, double y, double z) => Box(document, x, y, z, 1, 1, 1);

    private static DirectShape Box(Document document, double x, double y, double z, double dx, double dy, double dz) {
        using var loop = new CurveLoop();
        var points = new[] { new XYZ(x, y, z), new XYZ(x + dx, y, z), new XYZ(x + dx, y + dy, z), new XYZ(x, y + dy, z) };
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var body = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, dz);
        var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape([body]);
        return shape;
    }
}
