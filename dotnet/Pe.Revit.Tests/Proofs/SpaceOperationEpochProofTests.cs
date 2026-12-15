using Autodesk.Revit.DB.Events;
using Pe.Revit.Documents;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Families;
using Pe.Shared.RevitData.Space;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>Without change observation every sequence read mints a fresh value. One Space operation still takes one value
///     per document; two operations never share one. Real documents, real geometry, AppCore's real subscription paused.</summary>
public sealed class SpaceOperationEpochProofTests {
    [Test]
    public void AnUnobservedReadRecordsOneHostValue(UIApplication uiApplication) {
        var directory = Path.Combine(Path.GetTempPath(), "pe-op-epoch-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            Cubes(doc, 1);
            doc.SaveAs(Path.Combine(directory, "host.rvt"));
            using var pause = DocumentChanges.SuspendForTest();
            var world = SpaceWorld.Prepare(doc);
            var evidence = world.EvidenceFor(world.Partitions, Filter.Default);
            Assert.That(evidence.Sources[0].Revision.Epoch, Is.EqualTo(evidence.Revision), "Host source and evidence disagree.");
            using var expected = LinkedGeometryStore.ForHost(doc, SpaceWorld.HostGeneration(doc)! with { Epoch = evidence.Revision!.Value });
            Assert.That(expected, Is.Not.Null, "A saved clean host has a pack generation.");
            Assert.That(world.Partitions[0].Store?.PackPath, Is.EqualTo(expected!.PackPath), "Host pack generation disagrees with the evidence.");
            var again = SpaceWorld.Prepare(doc);
            Assert.That(again.CurrentEpoch, Is.GreaterThan(world.CurrentEpoch), "Two unobserved reads must never share a value.");
        } finally {
            doc.Close(false);
            Directory.Delete(directory, true);
        }
    }

    [Test]
    public void AnUnobservedReadCountsEachElementOnceAndKeepsItsIds(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        try {
            var ids = Cubes(doc, 3);
            using var pause = DocumentChanges.SuspendForTest();
            var world = SpaceWorld.Prepare(doc);
            var snapshot = GeometryLedger.Snapshot([key]);
            Assert.That(snapshot.Select(e => e.ElementId), Is.SupersetOf(ids), "Every element this read tessellated stays current.");
            Assert.That(snapshot.Select(e => e.Epoch).Distinct(), Is.EqualTo(new[] { world.CurrentEpoch }));
            var first = world.GeometryCost!;
            Assert.That(first.NewlyTessellatedCount, Is.GreaterThanOrEqualTo(ids.Length));
            // The ingest touches an element this operation already read: same epoch, counted once.
            Ingest.Element(doc.GetElement(ids[0].ToElementId()), 0, 0, [], Transform.Identity, [], new GeometryRead(), false);
            Assert.That(world.GeometryCost!.CumulativeTessellatedCount, Is.EqualTo(first.CumulativeTessellatedCount), "A re-touched element counted twice.");
            // A later unobserved operation is never reused: its tessellations count again. GeometryCost is live, so compare
            // against the first report as it was saved.
            var second = SpaceWorld.Prepare(doc).GeometryCost!;
            Assert.That(second.NewlyTessellatedCount, Is.EqualTo(first.NewlyTessellatedCount));
            Assert.That(second.CumulativeTessellatedCount, Is.EqualTo(first.CumulativeTessellatedCount + first.NewlyTessellatedCount));
        } finally {
            GeometryLedger.Closed(key);
            doc.Close(false);
        }
    }

    /// <summary>SCT-40: a test that forgets a subscription wired during the pause must not keep AppCore's paused.</summary>
    [Test]
    public void ALeakedTestSubscriptionIsDisposedAndRealEditsAdvanceTheOriginal(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var pause = DocumentChanges.SuspendForTest();
        var hand = new HandTracker();
        var leaked = DocumentChanges.Wire(hand);
        try {
            Assert.That(DocumentChanges.Of(doc), Is.Not.Null, "Control: the leaked subscription is in charge during the pause.");
            Assert.Throws<InvalidOperationException>(pause.Dispose, "The leak still fails its test.");
            Assert.That(leaked.IsActiveFor(hand), Is.False, "The leaked subscription must not stay in charge.");
            Assert.Throws<ObjectDisposedException>(() => leaked.Observe((_, _) => { }), "The leaked subscription must be disposed.");
            // Observed again: one opening, and a sequence that holds until an edit. Unobserved, both would mint per call.
            var opening = DocumentChanges.Of(doc);
            Assert.That(opening, Is.Not.Null.And.SameAs(DocumentChanges.Of(doc)));
            var resumed = DocumentChanges.Sequence(doc);
            Assert.That(DocumentChanges.Sequence(doc), Is.EqualTo(resumed));
            var id = Cubes(doc, 1)[0];
            Assert.That(DocumentChanges.Of(doc), Is.SameAs(opening));
            Assert.That(DocumentChanges.Sequence(doc), Is.GreaterThan(resumed), "A real edit must advance the original listener.");
            var shadow = DocShadow.For(doc);
            Assert.That(DocShadow.For(doc), Is.SameAs(shadow));
            shadow.Store(Family(id));
            Assert.That(shadow.TryGet(id, out _), Is.True);
            using (var transaction = new Transaction(doc, "Delete after a leaked resume")) {
                transaction.Start();
                doc.Delete(id.ToElementId());
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Assert.That(shadow.TryGet(id, out _), Is.False, "A real edit must reach the original shadow observer.");
        } finally {
            // Restores the session on base too, so a red run cannot poison later tests.
            leaked.Dispose();
            try { pause.Dispose(); } catch (InvalidOperationException) { }
            doc.Close(false);
        }
    }

    /// <summary>Observed, a standalone reread after an edit is charged to the live epoch, not the older world's.</summary>
    [Test]
    public void AnObservedCurveRereadAfterAnEditChargesTheLiveEpoch(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".dxf");
        try {
            File.WriteAllText(path, "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\n0\n10\n0\n20\n0\n30\n0\n11\n10\n21\n0\n31\n0\n0\nENDSEC\n0\nEOF\n");
            ElementId imported;
            using (var transaction = new Transaction(doc, "Import a CAD line")) {
                transaction.Start();
                var view = new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>().First(v => !v.IsTemplate);
                using var options = new DWGImportOptions { ThisViewOnly = false, Unit = ImportUnit.Foot, Placement = ImportPlacement.Origin };
                Assert.That(doc.Import(path, options, view, out imported), Is.True);
                transaction.Commit();
            }
            Assert.That(DocumentChanges.Of(doc), Is.Not.Null, "AppCore observes this document.");
            var clip = new Aabb(-1, -1, -1, 11, 1, 10);
            var world = SpaceWorld.Prepare(doc, clip, curves: true);
            Cubes(doc, 1);
            var live = SpaceWorld.Epoch(doc);
            Assert.That(live, Is.GreaterThan(world.CurrentEpoch), "Control: the edit advanced the opening.");
            var answer = Verbs.OriginalCurves(world, -1, 10, clip, new Filter(Kinds: [PrimKind.Curve2D]));
            Assert.That(answer.Searched.Candidates, Is.GreaterThan(0), "Control: the reread read the import's curves.");
            Assert.That(GeometryLedger.Snapshot([key]), Is.EquivalentTo(new[] { new TessellatedElement(key, live, imported.Value()) }),
                "The reread is charged to the live epoch, and the older world's ids leave the current set.");
        } finally {
            GeometryLedger.Closed(key);
            doc.Close(false);
            File.Delete(path);
        }
    }

    /// <summary>SCT-45: the two touches outside an operation, Verbs.OriginalCurves on an older world (host and link documents)
    ///     and the idle link prewitness (a link's Opened, AppCore.cs only), run in the payload, where AppCore wires change
    ///     observation before Space. Unpaused, each document either can touch has an opening, so Touch reads the live epoch.</summary>
    [Test]
    public void EveryDocumentAStandaloneTouchReachesIsObserved(UIApplication uiApplication) {
        var directory = Path.Combine(Path.GetTempPath(), "pe-touch-entry-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        Document? host = null;
        try {
            var sourcePath = SpaceGeometryLedgerLinksProofTests.CreateSource(uiApplication, directory);
            host = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
            Assert.That(DocumentChanges.Of(host), Is.Not.Null, "A new host is observed before any read.");
            var link = SpaceGeometryLedgerLinksProofTests.Link(host, sourcePath);
            Assert.That(DocumentChanges.Of(link.GetLinkDocument()!), Is.Not.Null, "A newly loaded link is observed before any read.");
            ((RevitLinkType)host.GetElement(link.GetTypeId())).Reload();
            Assert.That(DocumentChanges.Of(link.GetLinkDocument()!), Is.Not.Null, "A reloaded link, which queues the prewitness, is observed.");
        } finally {
            host?.Close(false);
            Directory.Delete(directory, true);
        }
    }

    private static long[] Cubes(Document document, int count) {
        using var transaction = new Transaction(document, "Operation epoch proof geometry");
        transaction.Start();
        var ids = Enumerable.Range(0, count).Select(i => {
            using var loop = new CurveLoop();
            var points = new[] { new XYZ(3 * i, 0, 0), new XYZ(3 * i + 1, 0, 0), new XYZ(3 * i + 1, 1, 0), new XYZ(3 * i, 1, 0) };
            for (var p = 0; p < 4; p++) loop.Append(Line.CreateBound(points[p], points[(p + 1) % 4]));
            using var body = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
            var shape = DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel));
            shape.SetShape([body]);
            return shape.Id.Value();
        }).ToArray();
        Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return ids;
    }

    private static FamilySnapshotRecord Family(long id) => new(id, $"unique-{id}", $"Family {id}",
        "Mechanical Equipment", VersionGuid: null, TypeNames: [], Parameters: [], Issues: [], IsPartial: false);

    private sealed class HandTracker : IDocumentTracker {
#pragma warning disable CS0067
        public event Action<TrackedDocument>? Opened;
        public event Action<DocumentKey>? Closed;
        public event Action<TrackedDocument, DocumentChangedEventArgs>? Changed;
        public event Action<TrackedDocument, ElementId>? ViewActivated;
        public event Action<TrackedDocument?>? ActiveChanged;
        public event Action<TrackedDocument, DocumentKey>? KeyChanged;
        public event Action<TrackedDocument, DocumentSavingEvent>? Saving;
        public event Action<TrackedDocument, DocumentSaveKind>? Saved;
        public event Action<TrackedDocument, RevitAPIEventStatus>? SynchronizationFinished;
#pragma warning restore CS0067
        public IReadOnlyList<TrackedDocument> Open => [];
        public TrackedDocument? Active => null;
        public Func<DocumentChangedEventArgs, bool>? ChangeFilter { get; set; }
        public TrackedDocument? Find(DocumentKey key) => null;
        public TrackedDocument Track(Document document) => throw new NotSupportedException();
    }
}
