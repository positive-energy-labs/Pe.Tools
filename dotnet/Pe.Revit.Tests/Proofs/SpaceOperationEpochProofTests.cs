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
            var retained = world.GeometryCost!.CumulativeTessellatedCount;
            // The ingest touches an element this operation already read: same epoch, counted once.
            Ingest.Element(doc.GetElement(ids[0].ToElementId()), 0, 0, [], Transform.Identity, [], new GeometryRead(), false);
            Assert.That(world.GeometryCost!.CumulativeTessellatedCount, Is.EqualTo(retained), "A re-touched element counted twice.");
            // A later unobserved operation is never reused: its tessellations count again.
            Assert.That(SpaceWorld.Prepare(doc).GeometryCost!.NewlyTessellatedCount, Is.EqualTo(world.GeometryCost!.NewlyTessellatedCount));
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
            var resumed = DocumentChanges.Sequence(doc);
            var id = Cubes(doc, 1)[0];
            Assert.That(DocumentChanges.Sequence(doc), Is.GreaterThan(resumed), "A real edit must advance the original listener.");
            DocShadow.For(doc).Store(Family(id));
            using (var transaction = new Transaction(doc, "Delete after a leaked resume")) {
                transaction.Start();
                doc.Delete(id.ToElementId());
                Assert.That(transaction.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            Assert.That(DocShadow.For(doc).TryGet(id, out _), Is.False, "A real edit must reach the original shadow observer.");
        } finally {
            // Restores the session on base too, so a red run cannot poison later tests.
            leaked.Dispose();
            try { pause.Dispose(); } catch (InvalidOperationException) { }
            doc.Close(false);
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
