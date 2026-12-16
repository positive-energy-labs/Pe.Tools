using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class SpaceRegionTests {
    private static readonly Placement Host = new("doc", null);
    private static readonly DocumentOpenFence Fence = new("incarnation", "open-1", 0);
    private static readonly Resolved Rules = new([SourceKind.Host, SourceKind.RevitLink], ["Ducts", "Walls"],
        [PrimKind.Solid, PrimKind.Mesh], [], [new SubjectExclusion("doc", Host, "self")]);
    private static readonly SearchedRegion Searched = new("doc", Fence, 9, new(0, 0, 0, 10, 10, 10), Rules, []);
    private static SearchedRegion Asked(Aabb reach) => Searched with { Reach = reach };

    [Test]
    public void ARegionAnswersOnlyNarrowerQuestionsInsideItsOwnReach() {
        Assert.That(Searched.Gap(Searched), Is.Null);
        var narrower = Asked(new(2, 2, 2, 8, 8, 8)) with {
            Rules = Rules with { Sources = [SourceKind.Host], Categories = ["walls"], Kinds = [PrimKind.Solid],
                Exclusions = [..Rules.Exclusions, new SubjectExclusion("doc", Host, "other")] }
        };
        Assert.That(Searched.Gap(narrower), Is.Null);

        Assert.That(Searched.Gap(Searched with { HostDocumentKey = "other" }), Is.EqualTo(RegionGap.OtherDocument));
        Assert.That(Searched.Gap(Searched with { Fence = Fence with { OpenId = "open-2" } }), Is.EqualTo(RegionGap.OtherOpening));
        Assert.That(Searched.Gap(Searched with { Revision = 10 }), Is.EqualTo(RegionGap.OtherRevision));
        Assert.That(Searched.Gap(Asked(new(2, 2, 2, 10.001, 8, 8))), Is.EqualTo(RegionGap.OutsideReach));
        foreach (var broader in new[] {
            Rules with { Categories = ["Ducts", "Walls", "Beams"] },
            Rules with { Exclusions = [] },
            Rules with { Representation = "link-boxes" },
            Rules with { Kinds = [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D] }
        }) Assert.That(Searched.Gap(Searched with { Rules = broader }), Is.EqualTo(RegionGap.BroaderRules));
    }

    [Test]
    public void AnOmissionWithheldOnlyWhereItCouldBeOrEverywhereWhenItsExtentIsUnknown() {
        var located = Searched with { Omissions = [new(Host, "pipe", CoverageReason.FailedGeometry, new(8, 8, 8, 9, 9, 9))] };
        Assert.That(located.Gap(Asked(new(0, 0, 0, 5, 5, 5))), Is.Null);
        Assert.That(located.Gap(Asked(new(0, 0, 0, 8.5, 8.5, 8.5))), Is.EqualTo(RegionGap.Omitted));
        var unread = Searched with { Omissions = [new(new("doc", "link"), null, CoverageReason.SourceUnread)] };
        Assert.That(unread.Gap(Asked(new(0, 0, 0, 1, 1, 1))), Is.EqualTo(RegionGap.Omitted));
    }

    [Test]
    public void UnrestrictedCategoryAcquisitionServesNarrowerQuestionsAndSameSourcesDetectsDrift() {
        var unrestricted = Searched with { Rules = Rules with { Categories = [], Exclusions = [] } };
        Assert.That(unrestricted.Gap(unrestricted), Is.Null);
        Assert.That(unrestricted.Gap(unrestricted with { Rules = unrestricted.Rules with { Categories = ["Walls"] } }), Is.Null);
        Assert.That(Searched.Gap(Searched with { Rules = Rules with { Categories = [] } }), Is.EqualTo(RegionGap.BroaderRules));

        var link = new Placement("doc", "link-1");
        var hostObs = new SourceObservation(Host, "doc", new(RevisionKind.Observed, 9, null, null, Fence),
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], SceneSourceState.Loaded);
        var linkObs = new SourceObservation(link, "link-doc", new(RevisionKind.Observed, 1, null, null, Fence),
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1], SceneSourceState.Loaded);
        Assert.That(SearchedRegionExtensions.SameSources([hostObs, linkObs], [linkObs, hostObs]), Is.True);
        var moved = linkObs.ToHost.ToArray();
        moved[12] = 12;
        Assert.That(SearchedRegionExtensions.SameSources([hostObs, linkObs], [hostObs, linkObs with { ToHost = moved }]), Is.False);
        Assert.That(SearchedRegionExtensions.SameSources([hostObs, linkObs], [hostObs, linkObs with { Availability = SceneSourceState.Unloaded }]), Is.False);
        Assert.That(SearchedRegionExtensions.SameSources([hostObs, linkObs], [hostObs, linkObs with { Revision = linkObs.Revision with { ChangeRevision = 2 } }]), Is.False);
    }
}
