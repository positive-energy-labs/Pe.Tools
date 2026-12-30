using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Public.Db;
using Pe.Revit.Public.Identity;
using Pe.Revit.Public.Wire;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class DocShadowTests {
    private static AuthoredFamilySnapshot Record(long familyId, bool isPartial = false) => new(
        familyId,
        $"unique-{familyId}",
        $"Family {familyId}",
        "Mechanical Equipment",
        VersionGuid: null,
        TypeNames: [],
        AuthoredParameters: [],
        Issues: [],
        IsPartial: isPartial
    );

    private static readonly DocumentKey Key = new("file", DocumentKind.Project, "file", "central", Title: "file");
    private static readonly DocumentOpening Opening = new("file", "session", 1, Title: "file", PathName: "file");
    private static readonly OpenFence FenceAfter = new("file", "session", 1, 2);
    private static readonly DocumentBasis BasisAfter = DocumentBasis.Create(Opening, FenceAfter);
    private static readonly TrackedDocumentSummary SummaryAfter = new(Key, FenceAfter, true, DateTimeOffset.UtcNow, BasisAfter);

    private static DocumentChange Delta(
        long[]? added = null,
        long[]? modified = null,
        long[]? deleted = null,
        DocumentSaveKind? saveKind = null,
        bool isOpaque = false
    ) => new(
        SummaryAfter,
        added ?? [],
        modified ?? [],
        deleted ?? [],
        [],
        saveKind,
        Synchronized: false,
        IsOpaque: isOpaque,
        Revision: 2);

    [Test]
    public void Symbol_change_evicts_only_its_family() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));
        shadow.Store(Record(2));

        shadow.Apply(Delta(modified: [99]), _ => new DeltaImpact(1, false, false));

        Assert.That(shadow.TryGet(1, out _), Is.False);
        Assert.That(shadow.TryGet(2, out _), Is.True);
    }

    [Test]
    public void Unrelated_change_evicts_nothing() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));

        shadow.Apply(Delta(modified: [42, 43]), _ => DeltaImpact.None);

        Assert.That(shadow.TryGet(1, out _), Is.True);
    }

    [Test]
    public void Deleted_id_matching_cached_family_evicts_it() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));
        shadow.Store(Record(2));

        shadow.Apply(Delta(deleted: [1]), _ => DeltaImpact.None);

        Assert.That(shadow.TryGet(1, out _), Is.False);
        Assert.That(shadow.TryGet(2, out _), Is.True);
    }

    [Test]
    public void Oversized_delta_clears_everything() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));
        shadow.Store(Record(2));

        var hugeDelta = Delta(modified: Enumerable.Range(1000, 600).Select(id => (long)id).ToArray());
        shadow.Apply(hugeDelta, _ => DeltaImpact.None);

        Assert.That(shadow.CachedFamilyCount, Is.Zero);
    }

    [Test]
    public void Partial_records_are_never_cached() {
        var shadow = new DocShadow();
        shadow.Store(Record(1, isPartial: true));

        Assert.That(shadow.TryGet(1, out _), Is.False);
    }

    [Test]
    public void Successful_save_without_edits_is_a_noop() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));

        shadow.Apply(Delta(saveKind: DocumentSaveKind.Save), _ => throw new InvalidOperationException("classify must not run for empty deltas"));

        Assert.That(shadow.TryGet(1, out _), Is.True);
    }

    [TestCase(true)]
    [TestCase(false)]
    public void Empty_rollback_or_incomplete_capture_invalidates(bool complete) {
        var shadow = new DocShadow();
        shadow.Store(Record(1));
        var change = Delta(isOpaque: !complete);
        shadow.Apply(change, _ => throw new InvalidOperationException());
        Assert.That(shadow.CachedFamilyCount, Is.Zero);
    }

    [Test]
    public void Unlisted_kind_keeps_authored_records() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));

        shadow.Apply(Delta(modified: [7]), _ => DeltaImpact.Unlisted);

        Assert.That(shadow.TryGet(1, out _), Is.True);
    }

    [Test]
    public void Unresolved_element_clears_cached_families_matching_relevance() {
        var shadow = new DocShadow();
        shadow.Store(Record(1));

        shadow.Apply(Delta(modified: [77]), _ => new DeltaImpact(null, true, true, Unresolved: true));

        Assert.That(shadow.CachedFamilyCount, Is.Zero);
    }
}

[TestFixture]
public sealed class FamiliesRelevanceClassifyTests {
    private static readonly DocumentOpening Opening = new("file", "session", 1, Title: "file", PathName: "file");
    private static readonly DocumentBasis Since = DocumentBasis.Create(Opening, new OpenFence("file", "session", 1, 1));
    private static readonly DocumentBasis After = DocumentBasis.Create(Opening, new OpenFence("file", "session", 1, 2));

    private static LoadedFamiliesRelevance Classify(DocumentChangeInterval interval, Func<long, DeltaImpact> classify) =>
        FamiliesRelevance.Classify(interval, Since, After, classify);

    private static DocumentChangeInterval Edit(params long[] modified) =>
        new(DocumentChangeIntervalVerdict.HasDelta, Since, After, [], modified, [], []);

    [Test]
    public void Geometry_only_edit_is_unaffected() =>
        Assert.That(Classify(Edit(42), _ => DeltaImpact.None).Verdict, Is.EqualTo(FamiliesRelevanceVerdict.Unaffected));

    [Test]
    public void Unlisted_kind_is_never_unaffected() =>
        Assert.That(Classify(Edit(42), _ => DeltaImpact.Unlisted).Verdict, Is.EqualTo(FamiliesRelevanceVerdict.Counts));

    [Test]
    public void Edit_naming_no_elements_is_unknown() =>
        Assert.That(Classify(Edit(), _ => throw new InvalidOperationException()).Verdict,
            Is.EqualTo(FamiliesRelevanceVerdict.Unknown));

    [Test]
    public void Save_moves_the_revision_without_content() =>
        Assert.That(Classify(new(DocumentChangeIntervalVerdict.HasDelta, Since, After, [], [], [], [], DocumentSaveKind.Save), _ => throw new InvalidOperationException()).Verdict,
            Is.EqualTo(FamiliesRelevanceVerdict.Unaffected));
}
