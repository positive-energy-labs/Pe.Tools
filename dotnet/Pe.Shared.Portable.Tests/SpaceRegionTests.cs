using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceRegionTests {
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly Placement Host = new("doc", null);
    private static readonly DocumentOpenFence Fence = new("incarnation", "open-1", 0);
    private static readonly Resolved Rules = new([SourceKind.Host, SourceKind.RevitLink], ["Ducts", "Walls"],
        [PrimKind.Solid, PrimKind.Mesh], [], [new SubjectExclusion("doc", Host, "self")]);
    private static readonly SearchedRegion Searched = new("doc", Fence, 9, new(0, 0, 0, 10, 10, 10), Rules, [], [ObservedSource(Host, Basis("doc", 9))]);
    private static SearchedRegion Asked(Aabb reach) => Searched with { Reach = reach };
    private static RegionGap? CoverGap(SearchedRegion searched, SearchedRegion asked) =>
        SpaceCoverage.Cover(searched.ToBasis(), searched.ToSearchedBoxes(), asked.ToCoverageAsk()).Gap?.RegionGap;

    [Test]
    public void OpeningAWorksetInvalidatesEvenAnEmptyRegion() {
        var now = Searched with { Sources = [Searched.Sources.Single() with { OpenWorksets = "1,2" }] };
        Assert.That(CoverGap(Searched, now), Is.Not.Null);
        Assert.That(Searched.Rebase([], now.Sources, []).Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
    }

    [Test]
    public void ChangedLinkVersionWithoutAnEditSpanCannotRenewAnEmptyRegion() {
        var link = ObservedSource(new Placement("doc", "link"), Basis("link-doc", 1));
        var linked = Searched with { Sources = [..Searched.Sources, link] };
        var changed = link with { Revision = link.Revision with { Version = "reloaded" } };
        var now = linked with { Sources = [..Searched.Sources, changed] };
        Assert.That(CoverGap(linked, now), Is.Not.Null);
        Assert.That(linked.Rebase([], now.Sources, []).Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
    }

    [TestCase(ChangeSubject.Level, RegionRebaseKind.Gap)]
    [TestCase(ChangeSubject.ElementType, RegionRebaseKind.Gap)]
    [TestCase(ChangeSubject.Import, RegionRebaseKind.Entrant)]
    public void EditedDependenciesCanAffectGeometryBeyondTheirNativeBox(ChangeSubject subject, RegionRebaseKind expected) {
        var curves = Searched with { Rules = Rules with { Kinds = [PrimKind.Curve2D] } };
        var after = Basis("doc", 10);
        var delta = new SourceChangeDelta(Host, new(Basis("doc", 9), after), true, [],
            [new(42, "edited", null, new(1, 1, -8, 2, 2, -7), true, subject)], []);
        var result = curves.Rebase([], [ObservedSource(Host, after)], [delta]);
        Assert.That(result.Rebase.Kind, Is.EqualTo(expected));
        Assert.That(result.Region, Is.Null);
    }

    [Test]
    public void PartialCaptureCannotUseTheSurvivingSolidToLocateTheFailedOne() {
        var surviving = new Aabb(1, 1, 1, 2, 2, 2);
        var failed = new Aabb(7, 7, 7, 8, 8, 8);
        var partial = Searched with { Omissions = [new(Host, "compound", CoverageReason.PartialGeometry, surviving)] };
        Assert.That(CoverGap(partial, Asked(failed)), Is.EqualTo(RegionGap.Omitted));
    }

    [Test]
    public void DisjointFocusCubesDoNotCoverTheMiddleOfTheirCrop() {
        static double[] Cube(int start) => (from x in new[] { start, start + 1 }
            from y in new[] { 0, 1 } from z in new[] { 0, 1 } from v in new[] { x, y, z } select (double)v).ToArray();
        var crop = new Aabb(0, 0, 0, 101, 1, 1);
        var scene = Searched with { Reach = crop, Rules = Rules with { Scope = crop, Reach = [Cube(0), Cube(100)] } };
        Assert.That(CoverGap(scene, Asked(new(50, 0, 0, 51, 1, 1))), Is.EqualTo(RegionGap.OutsideReach));
    }

    [Test]
    public void VerticalProbeHasTwoDistinctCornersAndNoAreaOutsideItsColumn() {
        var column = new Aabb(1, 2, 0, 1, 2, 10);
        var corners = Enumerable.Repeat(new double[] { 1, 2, 0, 1, 2, 10 }, 4).SelectMany(p => p).ToArray();
        var probe = Searched with { Reach = column, Rules = Rules with { Scope = column, Reach = [corners] } };
        Assert.That(CoverGap(probe, probe), Is.Null);
        Assert.That(CoverGap(probe, Asked(column.Expand(1))), Is.EqualTo(RegionGap.OutsideReach));
    }

    [Test]
    public void ARegionAnswersOnlyNarrowerQuestionsInsideItsOwnReach() {
        Assert.That(CoverGap(Searched, Searched), Is.Null);
        var narrower = Asked(new(2, 2, 2, 8, 8, 8)) with {
            Rules = Rules with { Sources = [SourceKind.Host], Categories = ["walls"], Kinds = [PrimKind.Solid],
                Exclusions = [..Rules.Exclusions, new SubjectExclusion("doc", Host, "other")] }
        };
        Assert.That(CoverGap(Searched, narrower), Is.Null);
        // Stricter Detail (Mesh) satisfies looser Detail (Outline) asks.
        Assert.That(CoverGap(Searched, Searched with { Rules = Rules with { Detail = SpaceDetail.Outline, AcquisitionRequested = false } }), Is.Null);

        Assert.That(CoverGap(Searched, Searched with { HostDocumentKey = "other" }), Is.EqualTo(RegionGap.OtherDocument));
        Assert.That(CoverGap(Searched, Searched with { Fence = Fence with { OpenId = "open-2" } }), Is.EqualTo(RegionGap.OtherOpening));
        Assert.That(CoverGap(Searched, Searched with { Revision = 10 }), Is.EqualTo(RegionGap.IncompleteInterval));
        Assert.That(CoverGap(Searched, Asked(new(2, 2, 2, 10.001, 8, 8))), Is.EqualTo(RegionGap.OutsideReach));
        foreach (var broader in new[] {
            Rules with { Categories = ["Ducts", "Walls", "Beams"] },
            Rules with { Exclusions = [] },
            Rules with { Detail = SpaceDetail.MeshWithCurves },
            Rules with { Kinds = [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] }
        }) Assert.That(CoverGap(Searched, Searched with { Rules = broader }), Is.EqualTo(RegionGap.BroaderRules));

        // Looser Detail (Outline) cannot satisfy a stricter Detail (Mesh) ask.
        var outlineOnly = Searched with { Rules = Rules with { Detail = SpaceDetail.Outline, AcquisitionRequested = false } };
        Assert.That(CoverGap(outlineOnly, Searched), Is.EqualTo(RegionGap.BroaderRules));
    }

    [Test]
    public void AnOmissionWithheldOnlyWhereItCouldBeOrEverywhereWhenItsExtentIsUnknown() {
        var located = Searched with { Omissions = [new(Host, "pipe", CoverageReason.FailedGeometry, new(8, 8, 8, 9, 9, 9))] };
        Assert.That(CoverGap(located, Asked(new(0, 0, 0, 5, 5, 5))), Is.Null);
        Assert.That(CoverGap(located, Asked(new(0, 0, 0, 8.5, 8.5, 8.5))), Is.EqualTo(RegionGap.Omitted));
        var unread = Searched with { Omissions = [new(new("doc", "link"), null, CoverageReason.SourceUnread)] };
        Assert.That(CoverGap(unread, Asked(new(0, 0, 0, 1, 1, 1))), Is.EqualTo(RegionGap.Omitted));
    }

    [Test]
    public void UnrestrictedCategoryAcquisitionServesNarrowerQuestionsAndSameSourcesDetectsDrift() {
        var unrestricted = Searched with { Rules = Rules with { Categories = [], Exclusions = [] } };
        Assert.That(CoverGap(unrestricted, unrestricted), Is.Null);
        Assert.That(CoverGap(unrestricted, unrestricted with { Rules = unrestricted.Rules with { Categories = ["Walls"] } }), Is.Null);
        Assert.That(CoverGap(Searched, Searched with { Rules = Rules with { Categories = [] } }), Is.EqualTo(RegionGap.BroaderRules));

        var link = new Placement("doc", "link-1");
        var hostObs = Searched.Sources.Single();
        var linkObs = ObservedSource(link, Basis("link-doc", 1),
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]);
        Assert.That(SourceObservations.SameSources([hostObs, linkObs], [linkObs, hostObs]), Is.True);
        var moved = linkObs.ToHost.ToArray();
        moved[12] = 12;
        Assert.That(SourceObservations.SameSources([hostObs, linkObs], [hostObs, linkObs with { ToHost = moved }]), Is.False);
        Assert.That(SourceObservations.SameSources([hostObs, linkObs], [hostObs, linkObs with { Availability = SceneSourceState.Unloaded }]), Is.False);
        Assert.That(SourceObservations.SameSources([hostObs, linkObs], [hostObs, linkObs with { Revision = linkObs.Revision with { ChangeRevision = 2 } }]), Is.False);
    }

    private static DocumentBasisRef Basis(string key, long revision, string? source = null, DocumentOpenFence? fence = null) =>
        new(key, source ?? $"{key}:source", fence ?? Fence, revision);
    private static SourceObservation ObservedSource(Placement placement, DocumentBasisRef basis, double[]? toHost = null,
        SceneSourceState state = SceneSourceState.Loaded) =>
        new(placement, basis.Key, new(RevisionKind.Observed, basis.Revision, null, null, basis.Fence, basis),
            toHost ?? Identity, state, "1");

    [Test]
    public void RebaseOutsideReachKeepsRegionValidAtNewBasisAndCitesDocumentChangeSpan() {
        var before = Basis("doc", 9);
        var after = Basis("doc", 10);
        var span = new DocumentChangeSpan(before, after);
        var observed = new ObservedRegionElement[] { new(Host, "doc", 101, "wall-1", "Walls", new(1, 1, 1, 2, 2, 2)) };
        var delta = new SourceChangeDelta(Host, span, Complete: true,
            Added: [new ChangedElementBox(201, "far-add", "Ducts", new(50, 50, 0, 52, 52, 2), Readable: true)],
            Modified: [new ChangedElementBox(202, "far-mod", "Walls", new(-20, -20, 0, -15, -15, 3), Readable: true)],
            Deleted: [999]);

        var result = Searched.Rebase(observed, [ObservedSource(Host, after)], [delta]);

        Assert.That(result.Rebase.Kind, Is.EqualTo(RegionRebaseKind.OutsideReach));
        Assert.That(result.Rebase.Gap, Is.Null);
        Assert.That(result.Rebase.Spans.Single(), Is.EqualTo(new SourceRebaseSpan(Host, span)));
        Assert.That(result.Region, Is.Not.Null);
        Assert.That(result.Region!.Revision, Is.EqualTo(10));
        Assert.That(CoverGap(result.Region, Searched with { Revision = 10, Sources = [ObservedSource(Host, after)] }), Is.Null);
    }

    [Test]
    public void RebaseEntrantNamesObstacleAndInvalidatesClearAndBlockedRoutes() {
        var before = Basis("doc", 9);
        var after = Basis("doc", 10);
        var span = new DocumentChangeSpan(before, after);
        var entrantBox = new Aabb(4, 4, 4, 6, 6, 6);
        var addedDelta = new SourceChangeDelta(Host, span, Complete: true,
            Added: [new ChangedElementBox(301, "equip-1", "Ducts", entrantBox, Readable: true)],
            Modified: [],
            Deleted: []);

        var addedResult = Searched.Rebase([], [ObservedSource(Host, after)], [addedDelta]);

        Assert.That(addedResult.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Entrant));
        Assert.That(addedResult.Region, Is.Null);
        Assert.That(addedResult.Rebase.Entrants.Single(), Is.EqualTo(
            new RegionRebaseSubject(Host, "doc", "equip-1", 301, "Ducts", entrantBox)));
        Assert.That(addedResult.Rebase.Reason, Does.Contain("equip-1"));
        Assert.That(addedResult.Rebase.Spans.Single().Span, Is.EqualTo(span));

        // A modified element moving into reach is also an entrant and overrides a simultaneous departure.
        var priorObserved = new ObservedRegionElement[] { new(Host, "doc", 101, "old-wall", "Walls", new(1, 1, 1, 2, 2, 2)) };
        var movedInDelta = new SourceChangeDelta(Host, span, Complete: true,
            Added: [],
            Modified: [new ChangedElementBox(302, "moved-in", "Walls", new(9, 9, 9, 12, 12, 12), Readable: true)],
            Deleted: [101]);

        var movedInResult = Searched.Rebase(priorObserved, [ObservedSource(Host, after)], [movedInDelta]);
        Assert.That(movedInResult.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Entrant));
        Assert.That(movedInResult.Rebase.Entrants.Select(e => e.UniqueId), Is.EqualTo(new[] { "moved-in" }));
        Assert.That(movedInResult.Rebase.Departures.Select(d => d.UniqueId), Is.EqualTo(new[] { "old-wall" }));
    }

    [Test]
    public void RebaseDepartureNamesDeletedAndMovedOutObservedIds() {
        var before = Basis("doc", 9);
        var after = Basis("doc", 10);
        var span = new DocumentChangeSpan(before, after);
        var priorBox = new Aabb(3, 3, 3, 5, 5, 5);
        var observed = new ObservedRegionElement[] {
            new(Host, "doc", 101, "deleted-obstacle", "Ducts", priorBox),
            new(Host, "doc", 102, "moved-obstacle", "Walls", new(6, 6, 6, 8, 8, 8))
        };

        // 1. Deleted observed element (cannot be resolved in Revit later; named via region's observed id map).
        var deletedDelta = new SourceChangeDelta(Host, span, Complete: true, Added: [], Modified: [], Deleted: [101]);
        var deletedResult = Searched.Rebase(observed, [ObservedSource(Host, after)], [deletedDelta]);

        Assert.That(deletedResult.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Departure));
        Assert.That(deletedResult.Region, Is.Null);
        Assert.That(deletedResult.Rebase.Departures.Single(), Is.EqualTo(
            new RegionRebaseSubject(Host, "doc", "deleted-obstacle", 101, "Ducts", priorBox)));
        Assert.That(deletedResult.Rebase.Spans.Single().Span, Is.EqualTo(span));

        // 2. Modified observed element whose new box moved completely outside reach.
        var movedOutDelta = new SourceChangeDelta(Host, span, Complete: true, Added: [],
            Modified: [new ChangedElementBox(102, "moved-obstacle", "Walls", new(50, 50, 50, 52, 52, 52), Readable: true)],
            Deleted: []);
        var movedOutResult = Searched.Rebase(observed, [ObservedSource(Host, after)], [movedOutDelta]);

        Assert.That(movedOutResult.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Departure));
        Assert.That(movedOutResult.Rebase.Departures.Single().UniqueId, Is.EqualTo("moved-obstacle"));
    }

    [Test]
    public void OpaqueRollbackWithNoIdsForcesAGapWhileASaveCanAdvance() {
        var after = Basis("doc", 10);
        var saved = new SourceChangeDelta(Host, new(Basis("doc", 9), after), true, [], [], []);
        var rollback = saved with { Complete = false, GapReason = "An edit named no elements." };
        RegionRebaseResult Check(SourceChangeDelta delta) =>
            Searched.Rebase([], [ObservedSource(Host, after)], [delta]);

        Assert.That(Check(saved).Rebase.Kind, Is.EqualTo(RegionRebaseKind.OutsideReach));
        var result = Check(rollback);
        Assert.That(result.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(result.Rebase.Gap, Is.EqualTo(RegionGap.IncompleteInterval));
        Assert.That(result.Rebase.Reason, Is.EqualTo(rollback.GapReason));
        Assert.That(result.Region, Is.Null);
    }

    [Test]
    public void RebaseIncompleteUnreadableOrMissingIntervalReturnsExplicitGapNeverFalseClear() {
        var before = Basis("doc", 9);
        var after = Basis("doc", 10);
        var span = new DocumentChangeSpan(before, after);
        var currentSources = new[] { ObservedSource(Host, after) };

        var cases = new[] {
            // Incomplete SDK interval
            Searched.Rebase([], currentSources,
                [new SourceChangeDelta(Host, span, Complete: false, [], [], [], "history overflow")]),
            // Missing delta for edited source
            Searched.Rebase([], currentSources, []),
            // Unreadable added element
            Searched.Rebase([], currentSources,
                [new SourceChangeDelta(Host, span, Complete: true,
                    [new ChangedElementBox(401, null, null, null, Readable: false)], [], [])]),
            // Readable model element with missing bounds
            Searched.Rebase([], currentSources,
                [new SourceChangeDelta(Host, span, Complete: true,
                    [new ChangedElementBox(402, "no-box", "Ducts", null, Readable: true)], [], [])]),
            // Mismatched span basis
            Searched.Rebase([], currentSources,
                [new SourceChangeDelta(Host, new DocumentChangeSpan(Basis("doc", 8), after), Complete: true, [], [], [])])
        };

        foreach (var result in cases) {
            Assert.That(result.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
            Assert.That(result.Rebase.Gap, Is.EqualTo(RegionGap.IncompleteInterval));
            Assert.That(result.Region, Is.Null);
        }

        // Link source edited with incomplete interval also yields Gap while citing both host and link spans.
        var link = new Placement("doc", "link-1");
        var linkBefore = Basis("link-doc", 1);
        var linkAfter = Basis("link-doc", 2);
        var linked = Searched with { Sources = [ObservedSource(Host, before), ObservedSource(link, linkBefore)] };
        var linkGap = linked.Rebase(
            [],
            [ObservedSource(Host, before), ObservedSource(link, linkAfter)],
            [new SourceChangeDelta(link, new DocumentChangeSpan(linkBefore, linkAfter), Complete: false, [], [], [])]);
        Assert.That(linkGap.Rebase.Kind, Is.EqualTo(RegionRebaseKind.Gap));
        Assert.That(linkGap.Rebase.Gap, Is.EqualTo(RegionGap.IncompleteInterval));
        Assert.That(linkGap.Rebase.Spans.Select(s => s.Placement), Is.EquivalentTo(new[] { Host, link }));
    }
}
