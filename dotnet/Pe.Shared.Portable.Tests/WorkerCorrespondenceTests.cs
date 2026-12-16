using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

public sealed class WorkerCorrespondenceTests {
    private static readonly double[] Identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    private static readonly DateTime FixedNow = new(2026, 12, 16, 12, 0, 0, DateTimeKind.Utc);
    private static readonly DocumentBasisRef PrimaryBasis = new(
        "file:project:primary.rvt",
        "file:project:primary.rvt",
        new DocumentOpenFence("inc-primary", "open-primary", 0),
        4);
    private static readonly DocumentBasisRef WorkerBasis = new(
        "draft:project:worker-scratch-copy",
        "draft:project:worker-scratch-copy",
        new DocumentOpenFence("inc-worker", "open-worker", 0),
        0);

    private static ScopedElementVersion[] SampleElements() => [
        new(null, "host-el-1", "11111111-1111-1111-1111-111111111111"),
        new(null, "host-el-2", "22222222-2222-2222-2222-222222222222"),
        new("link-ifc-1", "ifc-el-1", "33333333-3333-3333-3333-333333333333"),
    ];

    private static LinkInstanceFingerprint SampleLink(
        SceneSourceState state = SceneSourceState.Loaded,
        string? version = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        double[]? transform = null,
        string worksets = "",
        string? elementsHash = null
    ) => new(
        "link-ifc-1",
        state,
        state == SceneSourceState.Loaded ? version : null,
        transform ?? Identity,
        worksets,
        state == SceneSourceState.Loaded
            ? elementsHash ?? WorkerCorrespondence.ComputeElementsFingerprint([
                new ScopedElementVersion("link-ifc-1", "ifc-el-1", "33333333-3333-3333-3333-333333333333")
            ])
            : null);

    private static AcquisitionFingerprintRecord Record(
        DocumentBasisRef basis,
        string? docVersion = "99999999-9999-9999-9999-999999999999",
        ScopedElementVersion[]? elements = null,
        LinkInstanceFingerprint[]? links = null,
        string openWorksets = "",
        string? copyPath = @"C:\models\chadds.rvt",
        SavedFileWorkerRefusal? refusal = null
    ) {
        var list = elements ?? SampleElements();
        return new AcquisitionFingerprintRecord(
            basis,
            docVersion,
            WorkerCorrespondence.ComputeElementsFingerprint(list),
            list.Length,
            links ?? [SampleLink()],
            openWorksets,
            refusal is null ? copyPath : null,
            refusal);
    }

    [Test]
    public void MatchingPrimaryAndDetachedWorkerProducesMatchWithDistinctBases() {
        var primary = Record(PrimaryBasis);
        var worker = Record(WorkerBasis, copyPath: @"C:\scratch\worker-1.rvt");

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.True);
        Assert.That(result.Status, Is.EqualTo(WorkerCorrespondenceStatus.Match));
        Assert.That(result.GapKind, Is.Null);
        Assert.That(result.PrimaryBasis, Is.EqualTo(PrimaryBasis));
        Assert.That(result.WorkerBasis, Is.EqualTo(WorkerBasis));
        Assert.That(result.WorkerBasis.Key, Is.Not.EqualTo(result.PrimaryBasis.Key));
        Assert.That(result.MismatchedLinkUniqueIds, Is.Empty);
    }

    [Test]
    public void ElementVersionMismatchReturnsDatedGap() {
        var primary = Record(PrimaryBasis);
        var mutated = SampleElements();
        mutated[0] = mutated[0] with { VersionGuid = "ffffffff-ffff-ffff-ffff-ffffffffffff" };
        var worker = Record(WorkerBasis, elements: mutated);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.Status, Is.EqualTo(WorkerCorrespondenceStatus.Gap));
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.ElementFingerprintMismatch));
        Assert.That(result.EvaluatedAtUtc, Is.EqualTo(FixedNow));
    }

    [Test]
    public void LinkUnloadedInWorkerReturnsLinkStateMismatchGap() {
        var primary = Record(PrimaryBasis, links: [SampleLink(SceneSourceState.Loaded)]);
        var worker = Record(WorkerBasis, links: [SampleLink(SceneSourceState.Unloaded)]);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.LinkStateMismatch));
        Assert.That(result.MismatchedLinkUniqueIds, Is.EqualTo(new[] { "link-ifc-1" }));
    }

    [Test]
    public void LinkTransformMismatchReturnsLinkTransformMismatchGap() {
        var shifted = Identity.ToArray();
        shifted[12] = 15.0; // X translation moved by 15 ft
        var primary = Record(PrimaryBasis, links: [SampleLink(transform: Identity)]);
        var worker = Record(WorkerBasis, links: [SampleLink(transform: shifted)]);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.LinkTransformMismatch));
        Assert.That(result.MismatchedLinkUniqueIds, Is.EqualTo(new[] { "link-ifc-1" }));
    }

    [Test]
    public void LinkDocumentVersionMismatchReturnsLinkDocumentVersionMismatchGap() {
        var primary = Record(PrimaryBasis, links: [SampleLink(version: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")]);
        var worker = Record(WorkerBasis, links: [SampleLink(version: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")]);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.LinkDocumentVersionMismatch));
        Assert.That(result.MismatchedLinkUniqueIds, Is.EqualTo(new[] { "link-ifc-1" }));
    }

    [Test]
    public void UnsavedPrimaryRefusalReturnsPrimaryRefusedUnsavedGap() {
        var refusal = SavedFileWorkerEligibility.Check(isModified: true, isModelInCloud: false, @"C:\models\chadds.rvt", fileExists: true);
        Assert.That(refusal, Is.Not.Null);
        Assert.That(refusal!.Reason, Is.EqualTo(WorkerRefusalReason.UnsavedChanges));

        var primary = Record(PrimaryBasis, refusal: refusal);
        var worker = Record(WorkerBasis);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.PrimaryRefusedUnsaved));
    }

    [Test]
    public void CloudPrimaryRefusalReturnsPrimaryRefusedCloudGap() {
        var refusal = SavedFileWorkerEligibility.Check(isModified: false, isModelInCloud: true, @"C:\models\chadds.rvt", fileExists: true);
        Assert.That(refusal, Is.Not.Null);
        Assert.That(refusal!.Reason, Is.EqualTo(WorkerRefusalReason.CloudModel));

        var primary = Record(PrimaryBasis, refusal: refusal);
        var worker = Record(WorkerBasis);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.PrimaryRefusedCloud));
    }

    [Test]
    public void MissingSavedFileRefusalReturnsPrimaryRefusedNoSavedFileGap() {
        var refusal = SavedFileWorkerEligibility.Check(isModified: false, isModelInCloud: false, "", fileExists: false);
        Assert.That(refusal, Is.Not.Null);
        Assert.That(refusal!.Reason, Is.EqualTo(WorkerRefusalReason.NoSavedFile));

        var primary = Record(PrimaryBasis, refusal: refusal);
        var worker = Record(WorkerBasis);

        var result = WorkerCorrespondence.Verify(primary, worker, evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.PrimaryRefusedNoSavedFile));
    }

    [Test]
    public void PrimaryChangedSinceCopyReturnsPrimaryChangedSinceCopyGap() {
        var primary = Record(PrimaryBasis);
        var worker = Record(WorkerBasis);

        var result = WorkerCorrespondence.Verify(
            primary,
            worker,
            primaryChangedSinceCopy: true,
            primaryChangeReason: "Primary element 101 modified after copy.",
            evaluatedAtUtc: FixedNow);

        Assert.That(result.IsMatch, Is.False);
        Assert.That(result.GapKind, Is.EqualTo(WorkerCorrespondenceGapKind.PrimaryChangedSinceCopy));
        Assert.That(result.Reason, Does.Contain("101"));
    }

    [Test]
    public void ElementsFingerprintIsOrderIndependent() {
        var forward = SampleElements();
        var reversed = Enumerable.Reverse(forward).ToArray();

        Assert.That(
            WorkerCorrespondence.ComputeElementsFingerprint(forward),
            Is.EqualTo(WorkerCorrespondence.ComputeElementsFingerprint(reversed)));
    }
}
