using System.IO;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Native Revit proofs for nested attached links (mk-j1-2) and approximate scene completeness class (mk-j1-1 item 5).
///     Run by the driver on windows-desk.
/// </summary>
public sealed class SpaceNestedLinkProofTests {
    private static readonly RouteRequest Corridor = new(
        [0, 0, 0.5, 32, 20, 11.5],
        new([2, 10, 6], [1, 0, 0], 1),
        new([30, 10, 6], [-1, 0, 0], 1),
        1, 1, 0.167, 0.25, 1);

    [Test]
    public void NestedAttachedLinkDisclosesNestedOmissionAndPreventsFalseClear(UIApplication uiApplication) {
        var folder = Path.Combine(Path.GetTempPath(), "pe-nested-attached-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        var nestedPath = Path.Combine(folder, "nested.rvt");
        var middlePath = Path.Combine(folder, "middle.rvt");
        Document? host = null;
        try {
            // 1. Inner link: blocking cube placed inside the corridor after composed transform.
            var nestedDoc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                using (var tx = new Transaction(nestedDoc, "Create nested obstacle")) {
                    tx.Start();
                    Block(nestedDoc, 0, 0, 0, 4);
                    tx.Commit();
                }
                nestedDoc.SaveAs(nestedPath);
            } finally { nestedDoc.Close(false); }

            // 2. Middle link: attaches nested.rvt (AttachmentType.Attachment) translated by (5, 4, 2).
            string nestedInstanceUid;
            var middleDoc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                using (var tx = new Transaction(middleDoc, "Attach nested link")) {
                    tx.Start();
                    using var options = new RevitLinkOptions(false);
                    using var mp = ModelPathUtils.ConvertUserVisiblePathToModelPath(nestedPath);
                    var nestedTypeId = RevitLinkType.Create(middleDoc, mp, options).ElementId;
                    ((RevitLinkType)middleDoc.GetElement(nestedTypeId)).AttachmentType = AttachmentType.Attachment;
                    var nestedInst = RevitLinkInstance.Create(middleDoc, nestedTypeId);
                    ElementTransformUtils.MoveElement(middleDoc, nestedInst.Id, new XYZ(5, 4, 2));
                    nestedInstanceUid = nestedInst.UniqueId;
                    tx.Commit();
                }
                middleDoc.SaveAs(middlePath);
            } finally { middleDoc.Close(false); }

            // 3. Host: links middle.rvt translated by (10, 5, 2) -> nested obstacle sits at (15..19, 9..13, 4..8), directly in corridor.
            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            DirectShape hostFocus;
            string middleInstanceUid;
            using (var tx = new Transaction(host, "Link middle with nested attachment")) {
                tx.Start();
                hostFocus = Block(host, 1, 9, 5, 1);
                using var options = new RevitLinkOptions(false);
                using var mp = ModelPathUtils.ConvertUserVisiblePathToModelPath(middlePath);
                var middleTypeId = RevitLinkType.Create(host, mp, options).ElementId;
                var middleInst = RevitLinkInstance.Create(host, middleTypeId);
                ElementTransformUtils.MoveElement(host, middleInst.Id, new XYZ(10, 5, 2));
                middleInstanceUid = middleInst.UniqueId;
                tx.Commit();
            }

            var nestedTypesInHost = new FilteredElementCollector(host).OfClass(typeof(RevitLinkType))
                .Cast<RevitLinkType>().Where(t => t.IsNestedLink).ToList();
            Assert.That(nestedTypesInHost, Is.Not.Empty, "Revit must register the attached link as a nested RevitLinkType in host.");

            var hostKey = PeDocumentIdentity.KeyOf(host).Value;
            var expectedPlacement = new Pe.Shared.RevitData.Space.Placement(hostKey, $"{middleInstanceUid}/{nestedInstanceUid}");

            var route = Routing.Route(host, Corridor);
            Assert.Multiple(() => {
                Assert.That(route.Certified, Is.Empty, "A nested attached link must never allow a CLEAR route.");
                Assert.That(route.Advisory, Is.Not.Empty);
                Assert.That(route.Advisory.All(o => o.Verdict == RouteVerdict.Unknown), Is.True);
                Assert.That(route.Evidence.Coverage.Any(g => g.Placement == expectedPlacement && g.Reason == CoverageReason.Nested), Is.True);
                Assert.That(route.Evidence.SearchedRegion!.Omissions.Any(o => o.Placement == expectedPlacement && o.Reason == CoverageReason.Nested), Is.True);
                var nestedSource = route.Evidence.Sources.Single(s => s.Placement == expectedPlacement);
                Assert.That(nestedSource.Availability, Is.Not.EqualTo(SceneSourceState.Loaded));
                Assert.That(nestedSource.Revision.Reason, Is.EqualTo(RevisionUnavailableReason.Nested));
                Assert.That(nestedSource.ToHost[12], Is.EqualTo(15).Within(1e-5));
                Assert.That(nestedSource.ToHost[13], Is.EqualTo(9).Within(1e-5));
                Assert.That(nestedSource.ToHost[14], Is.EqualTo(4).Within(1e-5));
            });

            using var bytes = new MemoryStream();
            var scene = Scene.Write(host, new SceneRequest([hostFocus.Id.Value()], 25,
                ContextRepresentation: SceneContextRepresentation.Meshes), bytes);
            Assert.Multiple(() => {
                Assert.That(scene.Completeness.Complete, Is.False);
                Assert.That(scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
                Assert.That(scene.Completeness.LimitReason, Is.EqualTo("nested"));
                Assert.That(scene.Sources.Any(s => s.Placement == expectedPlacement && s.State != SceneSourceState.Loaded), Is.True);
                Assert.That(scene.Evidence.Coverage.Any(g => g.Placement == expectedPlacement && g.Reason == CoverageReason.Nested), Is.True);
            });
        } finally {
            if (host is not null) {
                GeometryLedger.Closed(PeDocumentIdentity.KeyOf(host).Value);
                host.Close(false);
            }
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
        }
    }

    [Test]
    public void NestedOverlayLinkDoesNotCreateFalseNestedOmission(UIApplication uiApplication) {
        var folder = Path.Combine(Path.GetTempPath(), "pe-nested-overlay-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        var overlayPath = Path.Combine(folder, "overlay.rvt");
        var middlePath = Path.Combine(folder, "middle-overlay.rvt");
        Document? host = null;
        try {
            var overlayDoc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                using (var tx = new Transaction(overlayDoc, "Create overlay block")) {
                    tx.Start();
                    Block(overlayDoc, 15, 9, 5, 2);
                    tx.Commit();
                }
                overlayDoc.SaveAs(overlayPath);
            } finally { overlayDoc.Close(false); }

            var middleDoc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            try {
                using (var tx = new Transaction(middleDoc, "Link overlay")) {
                    tx.Start();
                    using var options = new RevitLinkOptions(false);
                    using var mp = ModelPathUtils.ConvertUserVisiblePathToModelPath(overlayPath);
                    var overlayTypeId = RevitLinkType.Create(middleDoc, mp, options).ElementId;
                    ((RevitLinkType)middleDoc.GetElement(overlayTypeId)).AttachmentType = AttachmentType.Overlay;
                    _ = RevitLinkInstance.Create(middleDoc, overlayTypeId);
                    tx.Commit();
                }
                middleDoc.SaveAs(middlePath);
            } finally { middleDoc.Close(false); }

            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            using (var tx = new Transaction(host, "Link middle with overlay only")) {
                tx.Start();
                using var options = new RevitLinkOptions(false);
                using var mp = ModelPathUtils.ConvertUserVisiblePathToModelPath(middlePath);
                var middleTypeId = RevitLinkType.Create(host, mp, options).ElementId;
                _ = RevitLinkInstance.Create(host, middleTypeId);
                tx.Commit();
            }

            var route = Routing.Route(host, Corridor);
            Assert.That(route.Evidence.Coverage.Any(g => g.Reason == CoverageReason.Nested), Is.False,
                "Revit does not bring Overlay links into the host; they must not create false nested omissions.");
            Assert.That(route.Certified, Has.Count.EqualTo(1));
            Assert.That(route.Certified[0].Verdict, Is.EqualTo(RouteVerdict.Clear));
        } finally {
            if (host is not null) {
                GeometryLedger.Closed(PeDocumentIdentity.KeyOf(host).Value);
                host.Close(false);
            }
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
        }
    }

    [Test]
    public void SceneCompletenessDistinguishesExactMeshAndApproximateOverviewRepresentations(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            DirectShape focus;
            using (var tx = new Transaction(doc, "Create completeness witness")) {
                tx.Start();
                focus = Block(doc, 10000, 0, 0, 2);
                tx.Commit();
            }

            using var exactBytes = new MemoryStream();
            var exact = Scene.Write(doc, new SceneRequest([focus.Id.Value()], FocusOnly: true,
                ContextRepresentation: SceneContextRepresentation.Meshes), exactBytes);
            Assert.Multiple(() => {
                Assert.That(exact.Completeness.Complete, Is.True);
                Assert.That(exact.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Exact));
                Assert.That(exact.Completeness.ApproximateElements, Is.Zero);
            });

            using var overviewBytes = new MemoryStream();
            var overview = Scene.Write(doc, new SceneRequest([focus.Id.Value()], FocusOnly: true,
                ContextRepresentation: SceneContextRepresentation.Overview), overviewBytes);
            Assert.Multiple(() => {
                Assert.That(overview.Completeness.Complete, Is.True);
                Assert.That(overview.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Approximate));
                Assert.That(overview.Completeness.ApproximateElements, Is.GreaterThanOrEqualTo(1));
            });
        } finally {
            GeometryLedger.Closed(PeDocumentIdentity.KeyOf(doc).Value);
            doc.Close(false);
        }
    }

    private static DirectShape Block(Document document, double x, double y, double z, double size) {
        using var loop = new CurveLoop();
        XYZ[] points = [new(x, y, z), new(x + size, y, z), new(x + size, y + size, z), new(x, y + size, z)];
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, size);
        var shape = DirectShape.CreateElement(document, BuiltInCategory.OST_GenericModel.ToElementId());
        shape.SetShape([solid]);
        return shape;
    }
}
