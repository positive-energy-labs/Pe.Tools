using System.Buffers.Binary;
using System.Diagnostics;
using System.Text;
using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;
using Pe.Space.Ifc;

namespace Pe.Shared.Portable.Tests;

/// <summary>
///     Focused G1 proofs for the single-world direct-IFC replacement (<see cref="IfcDirectReconciler" />):
///     1) Native identity (real Revit ElementId/UniqueId/Category/HeightRole/Placement) + host + rotated multi-placement
///        shared PESG chunks + linked focus + truthful DirectIfc completeness (never Exact, preserved under Limited/Approximate).
///     2) Native-only strict clearance/containment/corridor/write authority + clean SpaceReplay.Compose upgrade to native.
///     3) Negative controls: missing element, duplicate GlobalId (C# AND real Python helper), shifted/inconsistent frame,
///        file changed since Revit metadata, unresolvable file (zero path disclosure), helper empty/partial/truncated/corrupt,
///        and zero env-selected executables (PE_IFC_HELPER_PATH ignored).
///     4) Real corpus through persistent <c>Pe.Space.Runner --serve</c> + staged self-contained Python <c>-I</c>
///        (<c>p02-f01.ifc</c>, <c>p05-f05.ifc</c>, <c>p09-f27.ifc</c>) with zero leftover <c>.ifc-helper/</c> scratch dirs.
/// </summary>
[TestFixture]
public sealed class SpaceIfcHybridWiringTests {
    private static readonly DocumentOpenFence HostFence = new("inc-g1-host", "open-g1-host", 1);
    private static readonly DocumentOpenFence LinkFence = new("inc-g1-link", "open-g1-link", 1);
    private static readonly DateTime FixedTime = new(2026, 12, 19, 8, 0, 0, DateTimeKind.Utc);
    private static readonly JsonSerializerSettings WireSettings = SpaceReplayProtocol.CreateJsonSettings();
    private static readonly Frame3 Rotated90At10_4 = new(
        new Vec3(10, 4, 0), new Vec3(0, 1, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1));

    private const string FootUnit =
        "#1=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n" +
        "#2=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#1);\n" +
        "#3=IFCCONVERSIONBASEDUNIT(#4,.LENGTHUNIT.,'FOOT',#2);\n" +
        "#5=IFCUNITASSIGNMENT((#3));\n";

    private const string MeterUnit =
        "#2=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n" +
        "#3=IFCUNITASSIGNMENT((#2));\n";

    private static string StepEnvelope(string unitLines, string bodyLines, string schema = "IFC4") =>
        "ISO-10303-21;\n" +
        "HEADER;\n" +
        "FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');\n" +
        "FILE_NAME('g1.ifc','2026-12-19T08:00:00',(''),(''),'Pe','Pe','');\n" +
        $"FILE_SCHEMA(('{schema}'));\n" +
        "ENDSEC;\n" +
        "DATA;\n" +
        unitLines +
        bodyLines +
        "ENDSEC;\n" +
        "END-ISO-10303-21;\n";

    private static string PolygonalBox(int idBase, string cls, string gid, double x0, double y0, double z0, double x1, double y1, double z1) {
        var pts = $"({x0:R},{y0:R},{z0:R}),({x1:R},{y0:R},{z0:R}),({x1:R},{y1:R},{z0:R}),({x0:R},{y1:R},{z0:R})," +
                  $"({x0:R},{y0:R},{z1:R}),({x1:R},{y0:R},{z1:R}),({x1:R},{y1:R},{z1:R}),({x0:R},{y1:R},{z1:R})";
        var p = idBase;
        var f = idBase + 1;
        return
            $"#{p}=IFCCARTESIANPOINTLIST3D(({pts}));\n" +
            $"#{f + 0}=IFCINDEXEDPOLYGONALFACE((1,4,3,2));\n" +
            $"#{f + 1}=IFCINDEXEDPOLYGONALFACE((5,6,7,8));\n" +
            $"#{f + 2}=IFCINDEXEDPOLYGONALFACE((1,2,6,5));\n" +
            $"#{f + 3}=IFCINDEXEDPOLYGONALFACE((2,3,7,6));\n" +
            $"#{f + 4}=IFCINDEXEDPOLYGONALFACE((3,4,8,7));\n" +
            $"#{f + 5}=IFCINDEXEDPOLYGONALFACE((4,1,5,8));\n" +
            $"#{f + 6}=IFCPOLYGONALFACESET(#{p},.T.,(#{f + 0},#{f + 1},#{f + 2},#{f + 3},#{f + 4},#{f + 5}),$);\n" +
            $"#{f + 7}=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#{f + 6}));\n" +
            $"#{f + 8}=IFCPRODUCTDEFINITIONSHAPE($,$,(#{f + 7}));\n" +
            $"#{f + 9}={cls}('{gid}',$,'E',$,$,$,#{f + 8},$);\n";
    }

    private static Triangle3[] SolidBoxTris(Aabb b) {
        var p000 = new Vec3(b.MinX, b.MinY, b.MinZ); var p100 = new Vec3(b.MaxX, b.MinY, b.MinZ);
        var p010 = new Vec3(b.MinX, b.MaxY, b.MinZ); var p110 = new Vec3(b.MaxX, b.MaxY, b.MinZ);
        var p001 = new Vec3(b.MinX, b.MinY, b.MaxZ); var p101 = new Vec3(b.MaxX, b.MinY, b.MaxZ);
        var p011 = new Vec3(b.MinX, b.MaxY, b.MaxZ); var p111 = new Vec3(b.MaxX, b.MaxY, b.MaxZ);
        return [
            new(p000, p010, p110), new(p000, p110, p100), new(p001, p101, p111), new(p001, p111, p011),
            new(p000, p100, p101), new(p000, p101, p001), new(p010, p011, p111), new(p010, p111, p110),
            new(p000, p001, p011), new(p000, p011, p010), new(p100, p110, p111), new(p100, p111, p101)
        ];
    }

    private static EncodedGeometryChunk EncodeSolidChunk(
        ObservationKey key, long elementId, string uniqueId, string category, Aabb box) {
        var tris = SolidBoxTris(box);
        var row = new PrimRow(0, elementId, uniqueId, category, PrimKind.Solid, box, tris.Length);
        return SpaceGeometryChunkCodec.Encode(key, category, [row], tris);
    }

    /// <summary>Builds a realistic Revit-attested pending snapshot (host native element + pending IFC link elements +
    /// private ephemeral <see cref="IfcDirectStagingManifest" />), matching what <c>Pe.Revit.Space/Scene.cs</c> emits.</summary>
    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks, IfcDirectStagingManifest Manifest) BuildRevitPendingCapture(
        string ifcFilePath,
        Aabb scope,
        (string IfcGuid, long ElementId, string UniqueId, string Category, Aabb LocalBox, bool IsFocus)[] pendingIfcElements,
        (string LinkUid, Frame3 ToHost)[] linkPlacements,
        bool includeHostDuct = true,
        long? overrideFileLength = null,
        long? overrideLastWriteTicks = null,
        IReadOnlyList<CoverageGap>? extraCoverage = null,
        Frame3? authoritativeIfcToLink = null,
        bool omitImportTransform = false
    ) {
        var fi = new FileInfo(ifcFilePath);
        var chunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        var chunkRefs = new List<GeometryChunkRef>();
        var hostElements = new List<PlacedElementRef>();
        var coverage = new List<CoverageGap>(extraCoverage ?? []);

        if (includeHostDuct) {
            var ductBox = new Aabb(0, 1, 2, 4, 2, 3);
            var key = new ObservationKey("host-doc", "host-duct-sa7-1", "host-duct-v1", RepresentationKind.NativeMesh);
            var enc = EncodeSolidChunk(key, 40001, "host-duct-sa7-1", "Ducts", ductBox);
            chunks[enc.Ref.Sha256] = enc.Bytes;
            chunkRefs.Add(enc.Ref);
            hostElements.Add(new PlacedElementRef(
                40001, "host-duct-sa7-1", enc.Ref.Sha256,
                AcquisitionOutcome.Acquired, AcquisitionReason.None,
                ductBox, "Ducts", -2008000, HeightRole.None));
        }

        var basisSources = new List<SourceObservation> {
            new(new Placement("host-doc", null), "host-doc",
                new SourceRevision(RevisionKind.Observed, 42, "host-v42", null, HostFence,
                    new DocumentBasisRef("host-doc", "local", HostFence, 42)),
                Frame3.Identity.ToMatrix(), SceneSourceState.Loaded, "")
        };
        var placedSources = new List<PlacedSourceSnapshot> {
            new(0, SourceKind.Host, new Placement("host-doc", null), "host-doc", hostElements, null, "HostModel", "local")
        };
        var manifestBindings = new List<IfcDirectSourceBinding>();
        var effectiveIfcToLink = omitImportTransform ? null : (authoritativeIfcToLink ?? Frame3.Identity).ToMatrix();
        var effectiveAuthority = omitImportTransform ? null : "test-authoritative-import-transform";
        var ticksValue = overrideLastWriteTicks ?? (fi.Exists ? fi.LastWriteTimeUtc.Ticks : FixedTime.Ticks);
        var ticksString = ticksValue.ToString(System.Globalization.CultureInfo.InvariantCulture);

        for (var idx = 0; idx < linkPlacements.Length; idx++) {
            var (linkUid, toHost) = linkPlacements[idx];
            var sourceIndex = idx + 1;
            var placement = new Placement("host-doc", linkUid);
            basisSources.Add(new SourceObservation(
                placement, "ifc-link-doc",
                new SourceRevision(RevisionKind.Observed, 7, "revit-link-v7", null, LinkFence,
                    new DocumentBasisRef("ifc-link-doc", "local", LinkFence, 7)),
                toHost.ToMatrix(), SceneSourceState.Loaded, ""));

            var linkObsElements = new List<PlacedElementRef>();
            var pendingList = new List<IfcDirectPendingElement>();
            foreach (var pe in pendingIfcElements) {
                var hostBox = IfcDirectReconciler.TransformBounds(toHost, pe.LocalBox);
                linkObsElements.Add(new PlacedElementRef(
                    pe.ElementId, pe.UniqueId, null,
                    AcquisitionOutcome.Approximate, AcquisitionReason.None,
                    hostBox, pe.Category, -2001320, HeightRole.Overhead));
                pendingList.Add(new IfcDirectPendingElement(
                    pe.ElementId, pe.UniqueId, pe.IfcGuid, pe.Category, -2001320, HeightRole.Overhead,
                    pe.LocalBox, hostBox, pe.IsFocus));
            }

            placedSources.Add(new PlacedSourceSnapshot(
                sourceIndex, SourceKind.IfcLink, placement, "ifc-link-doc",
                linkObsElements, 9001 + idx, "StructIfcLink", "local"));
            manifestBindings.Add(new IfcDirectSourceBinding(
                sourceIndex, placement, "ifc-link-doc", 9001 + idx, "revit-link-v7", 7, LinkFence,
                toHost.ToMatrix(), ifcFilePath,
                overrideFileLength ?? (fi.Exists ? fi.Length : 123),
                ticksString,
                pendingList,
                effectiveIfcToLink,
                effectiveAuthority));
        }

        var rules = new SpaceCaptureRules(
            [SourceKind.Host, SourceKind.RevitLink, SourceKind.IfcLink],
            [],
            [PrimKind.Solid, PrimKind.Mesh, PrimKind.Curve2D],
            [], []);

        var snapshot = new SpaceObservationSnapshot(
            SpaceReplayProtocol.SchemaVersion,
            "obs-pending-" + Guid.NewGuid().ToString("N")[..8],
            FixedTime,
            SpaceReplayProtocol.DefaultRuleVersion,
            SpatialEvidence.HostInternalFt,
            new EvidenceBasis("host-doc", HostFence, 42, basisSources),
            [new SpaceSearch([scope], SpaceDetail.Mesh, rules, [])],
            coverage,
            placedSources,
            chunkRefs,
            new SceneLevels(
                [new SceneLevelSource(0, "host-doc", null, "HostModel", "loaded", 1, [], null)],
                [new SceneLevelPlane([0, 0, 0], [0, 0, 1], [new SceneLevelMember(0, 10, "lvl-1", "Level 1", 0, true, null)])],
                new SceneLevelWork(0.1, 0, 0)));

        var manifest = new IfcDirectStagingManifest(
            SpaceReplayProtocol.SchemaVersion, "host-doc", HostFence, 42, manifestBindings);
        return (snapshot, chunks, manifest);
    }

    [Test]
    public void SingleWorldReconciliation_PreservesNativeIdentityMultiPlacementLinkedFocusAndTruthfulLabels() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-single-world-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var ifcPath = Path.Combine(tempDir, "secret-project-struct.ifc");
            File.WriteAllText(ifcPath, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_SHARED_BEAM_00001", 0, 0, 5, 4, 2, 7)), new UTF8Encoding(false));

            var scope = new Aabb(-2, -2, 0, 20, 14, 12);
            var beamLocal = new Aabb(0, 0, 5, 4, 2, 7);
            var (pendingSnap, nativeChunks, manifest) = BuildRevitPendingCapture(
                ifcPath, scope,
                [("G1_SHARED_BEAM_00001", 91001, "rvt-ifc-beam-1", "Structural Framing", beamLocal, IsFocus: true)],
                [("link-ifc-id", Frame3.Identity), ("link-ifc-rot", Rotated90At10_4)],
                includeHostDuct: true);

            SpaceObservationSnapshot? stagedSnap = null;
            var stagedChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);

            var resp = IfcDirectReconciler.Execute(
                pendingSnap, nativeChunks,
                new ReconcileIfcDirectRequest(manifest, DeadlineSeconds: 10, Threads: 1),
                invokeHelper: null,
                stageSnapshot: (snap, chunks) => {
                    stagedSnap = snap;
                    foreach (var kv in chunks) stagedChunks[kv.Key] = kv.Value;
                    return new SpaceStagingReceipt("tok-single-world",
                        new SpaceStagedFile("snap-sha", 1),
                        chunks.Select(kv => new SpaceStagedFile(kv.Key, kv.Value.LongLength)).ToArray(),
                        Scene: null);
                });

            Assert.That(resp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(resp.ReconcileIfcDirect, Is.Not.Null);
            var rec = resp.ReconcileIfcDirect!;
            Assert.That(rec.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled), rec.FallbackReason);
            Assert.That(rec.CanAuthorizeNativeClearanceOrWrite, Is.False);
            Assert.That(rec.Sources.Sum(s => s.ReconciledElements), Is.EqualTo(2));
            Assert.That(rec.Sources, Has.Count.EqualTo(2));
            Assert.That(rec.Sources.All(s => s.Route == IfcIngestRoute.CSharpFast), Is.True);

            // Both placements MUST share ONE source-local IfcDirectMesh chunk (plus 1 native host duct chunk = 2 total).
            Assert.That(stagedSnap!.Chunks.Count(c => c.Key.Representation == RepresentationKind.IfcDirectMesh), Is.EqualTo(1));

            // Privacy invariant: private IFC path must NEVER appear anywhere in response JSON or staged snapshot JSON!
            var respJson = JsonConvert.SerializeObject(resp, WireSettings);
            var snapJson = JsonConvert.SerializeObject(stagedSnap, WireSettings);
            Assert.That(respJson, Does.Not.Contain(ifcPath).And.Not.Contain("secret-project-struct.ifc"));
            Assert.That(snapJson, Does.Not.Contain(ifcPath).And.Not.Contain("secret-project-struct.ifc"));

            // Native identity preserved: real Revit ElementId (91001) and UniqueId ("rvt-ifc-beam-1"), NO "ifc:" synthetic ids!
            Assert.That(stagedSnap.RuleVersion, Is.EqualTo(SpaceReplayProtocol.DefaultRuleVersion));
            var ifcSrc1 = stagedSnap.Sources.Single(s => s.Placement.LinkUniqueId == "link-ifc-id");
            var ifcSrc2 = stagedSnap.Sources.Single(s => s.Placement.LinkUniqueId == "link-ifc-rot");
            Assert.That(ifcSrc1.Elements[0].ElementId, Is.EqualTo(91001));
            Assert.That(ifcSrc1.Elements[0].SubjectUniqueId, Is.EqualTo("rvt-ifc-beam-1"));
            Assert.That(ifcSrc1.Elements[0].Outcome, Is.EqualTo(AcquisitionOutcome.Approximate));
            Assert.That(ifcSrc1.Elements[0].ChunkSha256, Is.Not.Null.And.EqualTo(ifcSrc2.Elements[0].ChunkSha256));

            var directChunkRec = stagedSnap.Chunks.Single(c => c.Key.Representation == RepresentationKind.IfcDirectMesh);
            Assert.That(directChunkRec.Key.UniqueId, Is.EqualTo("rvt-ifc-beam-1"));
            Assert.That(directChunkRec.Key.VersionGuid, Does.StartWith("ifc-sha256:"));
            Assert.That(stagedSnap.Coverage.Count(g => g.Reason == CoverageReason.Approximate && g.SubjectUniqueId == "rvt-ifc-beam-1"), Is.EqualTo(2));

            // Ordinary UNFILTERED Scene (with LinkedFocus on the rotated IFC beam!) renders Host + BOTH IFC link placements!
            var linkedFocus = new SubjectExclusion("ifc-link-doc", new Placement("host-doc", "link-ifc-rot"), "rvt-ifc-beam-1");
            byte[]? stagedPsc1 = null;
            var sceneResp = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, stagedSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                        Scene: new SceneReplayRequest([linkedFocus], 12.0, SceneContextRepresentation.Meshes, Bounds: scope))),
                stagedChunks,
                cache: null,
                stageScene: write => {
                    using var ms = new MemoryStream();
                    write(ms);
                    stagedPsc1 = ms.ToArray();
                    return (new SpaceStagedFile(SpaceGeometryChunkCodec.ComputeSha256Hex(stagedPsc1), stagedPsc1.LongLength), null);
                });

            Assert.That(sceneResp.Status, Is.EqualTo(SpaceReplayStatus.Answered), sceneResp.Gap?.Reason);
            Assert.That(stagedPsc1, Is.Not.Null);
            Assert.That(Encoding.ASCII.GetString(stagedPsc1!, 0, 4), Is.EqualTo("PSC1"));
            Assert.That(sceneResp.Scene!.Artifact.Scene.FocusElements, Is.EqualTo(1));
            Assert.That(sceneResp.Scene.Artifact.Scene.ContextElements, Is.EqualTo(2)); // host duct + link-ifc-id beam
            Assert.That(sceneResp.Scene.Artifact.Scene.Elements, Is.EqualTo(3));
            Assert.That(sceneResp.Scene.Artifact.Scene.Triangles, Is.EqualTo(36)); // 12 host + 12 id + 12 rot
            Assert.That(sceneResp.Scene.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.DirectIfc));
            Assert.That(sceneResp.Scene.Artifact.Scene.Completeness.DirectIfc, Is.True);
            Assert.That(sceneResp.Scene.Artifact.Scene.Completeness.ApproximateElements, Is.EqualTo(2));
            Assert.That(sceneResp.Scene.Artifact.Scene.Completeness.Class, Is.Not.EqualTo(SceneCompletenessClass.Exact));

            // DirectIfc=true MUST survive under Overview (Approximate) and Limited (extra Revit omission)!
            var overviewResp = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, stagedSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                        Scene: new SceneReplayRequest([linkedFocus], 12.0, SceneContextRepresentation.Overview, Bounds: scope))),
                stagedChunks);
            Assert.That(overviewResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(overviewResp.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Approximate));
            Assert.That(overviewResp.Scene.Artifact.Scene.Completeness.DirectIfc, Is.True);

            var limitedSnap = stagedSnap with {
                Coverage = [.. stagedSnap.Coverage, new CoverageGap(new Placement("host-doc", null), "host-failed-1", CoverageReason.FailedGeometry, 1)]
            };
            var limitedResp = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, limitedSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                        Scene: new SceneReplayRequest([linkedFocus], 12.0, SceneContextRepresentation.Meshes, Bounds: scope))),
                stagedChunks);
            Assert.That(limitedResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(limitedResp.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.Limited));
            Assert.That(limitedResp.Scene.Artifact.Scene.Completeness.DirectIfc, Is.True);

            // Missing/blank RuleVersion NEVER labels Exact.
            var blankRuleResp = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, stagedSnap with { RuleVersion = "" },
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                        Scene: new SceneReplayRequest([linkedFocus], 12.0, SceneContextRepresentation.Meshes, Bounds: scope))),
                stagedChunks);
            Assert.That(blankRuleResp.Status, Is.EqualTo(SpaceReplayStatus.Answered));
            Assert.That(blankRuleResp.Scene!.Artifact.Scene.Completeness.Class, Is.Not.EqualTo(SceneCompletenessClass.Exact));
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void StrictQueriesWithholdClearanceAndUpgradeCleanlyToNativeViaCompose() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-strict-upgrade-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var ifcPath = Path.Combine(tempDir, "beam.ifc");
            File.WriteAllText(ifcPath, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_STRICT_BEAM_00001", 0, 0, 5, 4, 2, 7)), new UTF8Encoding(false));

            var scope = new Aabb(-2, -2, 0, 15, 15, 12);
            var beamLocal = new Aabb(0, 0, 5, 4, 2, 7);
            var (pendingSnap, nativeChunks, manifest) = BuildRevitPendingCapture(
                ifcPath, scope,
                [("G1_STRICT_BEAM_00001", 91001, "rvt-ifc-beam-1", "Structural Framing", beamLocal, IsFocus: false)],
                [("link-ifc-1", Frame3.Identity)],
                includeHostDuct: true);

            SpaceObservationSnapshot? directSnap = null;
            var directChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
            var recResp = IfcDirectReconciler.Execute(pendingSnap, nativeChunks,
                new ReconcileIfcDirectRequest(manifest, DeadlineSeconds: 10, Threads: 1),
                invokeHelper: null,
                stageSnapshot: (snap, chunks) => {
                    directSnap = snap;
                    foreach (var kv in chunks) directChunks[kv.Key] = kv.Value;
                    return new SpaceStagingReceipt("tok-strict", new SpaceStagedFile("s", 1), [], null);
                });
            Assert.That(recResp.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled));

            // 1) Direct-IFC snapshot is NEVER native write-eligible.
            Assert.That(IfcDirectReconciler.IsNativeWriteEligible(directSnap), Is.False);
            Assert.That(IfcDirectReconciler.IsNativeWriteEligible(null), Is.False);

            // 2) Strict Sweep / Containment / Corridor MUST return Gap(BroaderRules) with NeededBox + NeededDetail
            //    so dispatch.ts recaptures native geometry — NEVER FullClear / Outside / Clear!
            var sweepQ = new SpaceReplayQuestion(SpaceReplayQuestionKind.Sweep,
                Sweep: new SweepRequest(new Region("box", Box: [0, 0, 0, 14, 14, 11]), [[8, 8, 6], [12, 8, 6]], 1, 1, 0));
            var sweepDirect = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, directSnap, sweepQ), directChunks);
            Assert.That(sweepDirect.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(sweepDirect.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));
            Assert.That(sweepDirect.Gap.NeededBox, Is.Not.Null);
            Assert.That(sweepDirect.Gap.NeededDetail, Is.EqualTo(SpaceDetail.Mesh));

            var containDirect = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, directSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Containment,
                        Containment: new PointContainmentRequest([10, 10, 6]))),
                directChunks);
            Assert.That(containDirect.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(containDirect.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

            var corrDirect = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, directSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor,
                        Corridor: new CorridorQueryRequest([0, 0, 0, 14, 14, 11]))),
                directChunks);
            Assert.That(corrDirect.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(corrDirect.Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.BroaderRules));

            // 3) Native Revit recapture on the SAME EvidenceBasis composes cleanly over the direct-IFC snapshot
            //    via SpaceReplay.Compose (Acquired dominates Approximate, zero digest conflict!) and certifies strict Sweep!
            var nativeBeamKey = new ObservationKey("ifc-link-doc", "rvt-ifc-beam-1", "revit-native-v7", RepresentationKind.NativeMesh);
            var nativeBeamChunk = EncodeSolidChunk(nativeBeamKey, 91001, "rvt-ifc-beam-1", "Structural Framing", beamLocal);
            var linkPlacement = new Placement("host-doc", "link-ifc-1");
            var nativeRecapture = directSnap! with {
                ObservationId = "obs-native-recapture",
                Searches = directSnap.Searches.Select(s => s with { Omissions = [] }).ToArray(),
                Sources = directSnap.Sources.Select(s => s.Placement == linkPlacement
                    ? s with {
                        Elements = [new PlacedElementRef(
                            91001, "rvt-ifc-beam-1", nativeBeamChunk.Ref.Sha256,
                            AcquisitionOutcome.Acquired, AcquisitionReason.None,
                            beamLocal, "Structural Framing", -2001320, HeightRole.Overhead)]
                    }
                    : s).ToArray(),
                Coverage = [],
                Chunks = [.. directSnap.Chunks.Where(c => c.Key.Representation != RepresentationKind.IfcDirectMesh),
                    nativeBeamChunk.Ref]
            };

            var merged = SpaceReplay.Compose([directSnap, nativeRecapture]);
            Assert.That(merged.Gap, Is.Null, merged.Gap?.Reason);
            Assert.That(merged.Snapshot, Is.Not.Null);
            Assert.That(IfcDirectReconciler.IsNativeWriteEligible(merged.Snapshot), Is.True,
                "SpaceReplay.Compose must prune superseded IfcDirectMesh chunks once all elements are upgraded natively.");

            var mergedChunks = new Dictionary<string, byte[]>(directChunks, StringComparer.OrdinalIgnoreCase) {
                [nativeBeamChunk.Ref.Sha256] = nativeBeamChunk.Bytes
            };
            var sweepNative = SpaceReplay.Execute(
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, merged.Snapshot, sweepQ), mergedChunks);
            Assert.That(sweepNative.Status, Is.EqualTo(SpaceReplayStatus.Answered), sweepNative.Gap?.Reason);
            Assert.That(sweepNative.Sweep!.Verdict, Is.EqualTo(SweepClearanceVerdict.FullClear));
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void NegativeControls_MissingDuplicateShiftChangedUnresolvableAndHelperCorruption_FallBackWithoutPathLeak() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-neg-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var scope = new Aabb(-2, -2, 0, 20, 20, 15);
            var beamLocal = new Aabb(0, 0, 5, 4, 2, 7);

            // 1) Missing requested element -> ifc-elements-missing
            var oneBeamIfc = Path.Combine(tempDir, "one-beam.ifc");
            File.WriteAllText(oneBeamIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_PRESENT_000000001", 0, 0, 5, 4, 2, 7)), new UTF8Encoding(false));
            var (snapMiss, chunksMiss, manMiss) = BuildRevitPendingCapture(oneBeamIfc, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", beamLocal, false),
                 ("G1_ABSENT_0000000002", 2, "rvt-2", "Structural Framing", new Aabb(5, 0, 5, 8, 2, 7), false)],
                [("link-1", Frame3.Identity)]);
            var rMiss = IfcDirectReconciler.Execute(snapMiss, chunksMiss, new ReconcileIfcDirectRequest(manMiss), null, null);
            Assert.That(rMiss.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rMiss.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-elements-missing"));

            // 2) Duplicate GlobalId in C# fast path -> ifc-duplicate-guid
            var dupIfc = Path.Combine(tempDir, "dup.ifc");
            File.WriteAllText(dupIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_DUP_GUID_00000001", 0, 0, 5, 4, 2, 7) +
                PolygonalBox(50, "IFCBEAM", "G1_DUP_GUID_00000001", 6, 0, 5, 10, 2, 7)), new UTF8Encoding(false));
            var (snapDup, chunksDup, manDup) = BuildRevitPendingCapture(dupIfc, scope,
                [("G1_DUP_GUID_00000001", 1, "rvt-1", "Structural Framing", beamLocal, false)],
                [("link-1", Frame3.Identity)]);
            var rDup = IfcDirectReconciler.Execute(snapDup, chunksDup, new ReconcileIfcDirectRequest(manDup), null, null);
            Assert.That(rDup.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rDup.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-duplicate-guid"));

            // 3) Missing authoritative IFC-to-link transform on a symmetric cube -> NEVER accepts identity from bounds alone!
            var symCubeIfc = Path.Combine(tempDir, "sym-cube.ifc");
            File.WriteAllText(symCubeIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_SYM_CUBE_00000001", 0, 0, 0, 2, 2, 2)), new UTF8Encoding(false));
            var (snapUnattested, chunksUnattested, manUnattested) = BuildRevitPendingCapture(symCubeIfc, scope,
                [("G1_SYM_CUBE_00000001", 1, "rvt-sym-1", "Structural Framing", new Aabb(0, 0, 0, 2, 2, 2), false)],
                [("link-1", Frame3.Identity)],
                omitImportTransform: true);
            var rUnattested = IfcDirectReconciler.Execute(snapUnattested, chunksUnattested, new ReconcileIfcDirectRequest(manUnattested), null, null);
            Assert.That(rUnattested.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rUnattested.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-import-transform-unavailable"));

            // 3a) Non-identity rigid authoritative IFC-to-link transform reconciles cleanly WITHOUT fitting!
            var shiftedImportFrame = new Frame3(new Vec3(10, 0, 0), new Vec3(1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, 0, 1));
            var (snapAuthShift, chunksAuthShift, manAuthShift) = BuildRevitPendingCapture(oneBeamIfc, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", new Aabb(10, 0, 5, 14, 2, 7), false)],
                [("link-1", Frame3.Identity)],
                authoritativeIfcToLink: shiftedImportFrame);
            var rAuthShift = IfcDirectReconciler.Execute(snapAuthShift, chunksAuthShift, new ReconcileIfcDirectRequest(manAuthShift), null, null);
            Assert.That(rAuthShift.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled));

            // 3b) Single element displaced by 0.001 ft (> float32 ULP bound ~1.9e-5 ft) -> NEVER invents a shift (ifc-frame-mismatch)!
            var subMmShiftBox = new Aabb(0.001, 0, 5, 4.001, 2, 7);
            var (snapShift1, chunksShift1, manShift1) = BuildRevitPendingCapture(oneBeamIfc, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", subMmShiftBox, false)],
                [("link-1", Frame3.Identity)]);
            var rShift1 = IfcDirectReconciler.Execute(snapShift1, chunksShift1, new ReconcileIfcDirectRequest(manShift1), null, null);
            Assert.That(rShift1.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rShift1.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-frame-mismatch"));
            Assert.That(string.Join(" ", rShift1.ReconcileIfcDirect.Reasons), Does.Contain("without inventing a shift"));

            // 4) Two identical/symmetric boxes BOTH uniformly displaced by exact +10 ft in X ->
            //    MUST fail closed (ifc-frame-mismatch) and NEVER infer or apply a median +10 ft translation!
            var twoBeamIfc = Path.Combine(tempDir, "two-beam.ifc");
            File.WriteAllText(twoBeamIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_TWO_A_00000000001", 0, 0, 5, 4, 2, 7) +
                PolygonalBox(50, "IFCBEAM", "G1_TWO_B_00000000002", 6, 0, 5, 10, 2, 7)), new UTF8Encoding(false));
            var (snapUniformShift, chunksUniformShift, manUniformShift) = BuildRevitPendingCapture(twoBeamIfc, scope,
                [("G1_TWO_A_00000000001", 1, "rvt-1", "Structural Framing", new Aabb(10, 0, 5, 14, 2, 7), false),
                 ("G1_TWO_B_00000000002", 2, "rvt-2", "Structural Framing", new Aabb(16, 0, 5, 20, 2, 7), false)],
                [("link-1", Frame3.Identity)]);
            var rUniformShift = IfcDirectReconciler.Execute(snapUniformShift, chunksUniformShift, new ReconcileIfcDirectRequest(manUniformShift), null, null);
            Assert.That(rUniformShift.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rUniformShift.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-frame-mismatch"));

            // 4b) Reverse reconciliation: omitted ENTIRE pending IFC placement in manifest -> ifc-placement-omitted!
            var (snapTwoPl, chunksTwoPl, manTwoPl) = BuildRevitPendingCapture(oneBeamIfc, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", beamLocal, false)],
                [("link-1", Frame3.Identity), ("link-2", Rotated90At10_4)]);
            var manOmittedPlacement = manTwoPl with { Sources = [manTwoPl.Sources[0]] };
            var rOmitPlacement = IfcDirectReconciler.Execute(snapTwoPl, chunksTwoPl, new ReconcileIfcDirectRequest(manOmittedPlacement), null, null);
            Assert.That(rOmitPlacement.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rOmitPlacement.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-placement-omitted"));

            // 4c) Reverse reconciliation: omitted pending element ROW in manifest -> ifc-row-omitted!
            var (snapTwoRow, chunksTwoRow, manTwoRow) = BuildRevitPendingCapture(twoBeamIfc, scope,
                [("G1_TWO_A_00000000001", 1, "rvt-1", "Structural Framing", beamLocal, false),
                 ("G1_TWO_B_00000000002", 2, "rvt-2", "Structural Framing", new Aabb(6, 0, 5, 10, 2, 7), false)],
                [("link-1", Frame3.Identity)]);
            var manOmittedRow = manTwoRow with {
                Sources = [manTwoRow.Sources[0] with { Elements = [manTwoRow.Sources[0].Elements[0]] }]
            };
            var rOmitRow = IfcDirectReconciler.Execute(snapTwoRow, chunksTwoRow, new ReconcileIfcDirectRequest(manOmittedRow), null, null);
            Assert.That(rOmitRow.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rOmitRow.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-row-omitted"));

            // 5) File modified since Revit recorded (FileLength, FileLastWriteUtcTicks) -> ifc-file-changed
            var (snapChg, chunksChg, manChg) = BuildRevitPendingCapture(oneBeamIfc, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", beamLocal, false)],
                [("link-1", Frame3.Identity)],
                overrideFileLength: 999999);
            var rChg = IfcDirectReconciler.Execute(snapChg, chunksChg, new ReconcileIfcDirectRequest(manChg), null, null);
            Assert.That(rChg.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rChg.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-file-changed"));

            // 6) Unresolvable/missing file -> ifc-file-unresolvable AND zero path disclosure in JSON!
            var missingPath = Path.Combine(tempDir, "confidential-client-missing.ifc");
            var (snapMissingFile, chunksMissingFile, manMissingFile) = BuildRevitPendingCapture(missingPath, scope,
                [("G1_PRESENT_000000001", 1, "rvt-1", "Structural Framing", beamLocal, false)],
                [("link-1", Frame3.Identity)]);
            var rMissingFile = IfcDirectReconciler.Execute(snapMissingFile, chunksMissingFile, new ReconcileIfcDirectRequest(manMissingFile), null, null);
            Assert.That(rMissingFile.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rMissingFile.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-file-unresolvable"));
            var missingJson = JsonConvert.SerializeObject(rMissingFile, WireSettings);
            Assert.That(missingJson, Does.Not.Contain(missingPath).And.Not.Contain("confidential-client-missing.ifc"));

            // 7) Helper empty, truncated (EmittedElements != Elements.Count), and corrupt (MalformedRowCount/MissingChunkCount)
            var constructiveIfc = Path.Combine(tempDir, "constructive.ifc");
            var constructiveBytes = Encoding.UTF8.GetBytes(
                "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('c.ifc','2026-12-19',(''),(''),'','','');\n" +
                "FILE_SCHEMA(('IFC2X3'));\nENDSEC;\nDATA;\n" + MeterUnit +
                "#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.0,1.0);\n" +
                "#11=IFCDIRECTION((0.,0.,1.));\n" +
                "#12=IFCEXTRUDEDAREASOLID(#10,$,#11,2.0);\n" +
                "#13=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#12));\n" +
                "#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));\n" +
                "#15=IFCWALL('G1_CONSTR_WALL_00001',$,'W',$,$,$,#14,$);\n" +
                "ENDSEC;\nEND-ISO-10303-21;\n");
            File.WriteAllBytes(constructiveIfc, constructiveBytes);
            var sha = SpaceGeometryChunkCodec.ComputeSha256Hex(constructiveBytes);
            var (snapConstr, chunksConstr, manConstr) = BuildRevitPendingCapture(constructiveIfc, scope,
                [("G1_CONSTR_WALL_00001", 1, "rvt-w1", "Walls", new Aabb(0, 0, 0, 3.3, 3.3, 6.6), false)],
                [("link-1", Frame3.Identity)]);

            var rEmpty = IfcDirectReconciler.Execute(snapConstr, chunksConstr, new ReconcileIfcDirectRequest(manConstr),
                invokeHelper: (_, _, _, _, _, _) => new IfcHelperResult(true, null, null,
                    new IfcHelperOutput("pe-ifc-helper/1", "0.9.0", sha, constructiveBytes.LongLength, "IFC2X3",
                        false, 1, 1, 100, 1, 0, 0, [], [], [], new Dictionary<string, byte[]>()), 5),
                stageSnapshot: null);
            Assert.That(rEmpty.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rEmpty.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-empty-output"));

            var rTrunc = IfcDirectReconciler.Execute(snapConstr, chunksConstr, new ReconcileIfcDirectRequest(manConstr),
                invokeHelper: (_, _, _, _, _, _) => new IfcHelperResult(true, null, null,
                    new IfcHelperOutput("pe-ifc-helper/1", "0.9.0", sha, constructiveBytes.LongLength, "IFC2X3",
                        false, 1, 1, 100, 1, 1, EmittedElements: 2, [], [], [], new Dictionary<string, byte[]>()), 5),
                stageSnapshot: null);
            Assert.That(rTrunc.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rTrunc.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-corrupt-output"));

            var rCorrupt = IfcDirectReconciler.Execute(snapConstr, chunksConstr, new ReconcileIfcDirectRequest(manConstr),
                invokeHelper: (_, _, _, _, _, _) => new IfcHelperResult(true, null, null,
                    new IfcHelperOutput("pe-ifc-helper/1", "0.9.0", sha, constructiveBytes.LongLength, "IFC2X3",
                        false, 1, 1, 100, 1, 1, 1, [], [], [], new Dictionary<string, byte[]>(), MalformedRowCount: 1), 5),
                stageSnapshot: null);
            Assert.That(rCorrupt.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rCorrupt.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-corrupt-output"));

            var rBadDeflection = IfcDirectReconciler.Execute(snapConstr, chunksConstr, new ReconcileIfcDirectRequest(manConstr),
                invokeHelper: (_, _, _, _, _, _) => new IfcHelperResult(true, null, null,
                    new IfcHelperOutput("pe-ifc-helper/1", "0.9.0", sha, constructiveBytes.LongLength, "IFC2X3",
                        false, 1, 1, 100, 1, 1, 1, [], [], [], new Dictionary<string, byte[]>(),
                        MesherLinearDeflectionFt: 1.0), 5),
                stageSnapshot: null);
            Assert.That(rBadDeflection.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rBadDeflection.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-corrupt-output"));
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void Review3Repro_F1_DotNetTicksSurviveJsJsonRoundtrip_AndZeroTicksRefused() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-r3-f1-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var scope = new Aabb(-5, -5, -5, 20, 20, 20);
            var ifcPath = Path.Combine(tempDir, "ticks-beam.ifc");
            File.WriteAllText(ifcPath, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_TICKS_BEAM_000001", 0, 0, 5, 4, 2, 7)), new UTF8Encoding(false));
            // Real nonzero .NET timestamp with non-zero low decimal digits (> 2^53).
            File.SetLastWriteTimeUtc(ifcPath, new DateTime(639386700000123456L, DateTimeKind.Utc));

            var beamBox = new Aabb(0, 0, 5, 4, 2, 7);
            var (snap, chunks, man) = BuildRevitPendingCapture(ifcPath, scope,
                [("G1_TICKS_BEAM_000001", 100, "rvt-ticks-1", "Structural Framing", beamBox, false)],
                [("link-ticks", Frame3.Identity)]);

            // Roundtrip real serialized IfcDirectStagingManifest through Node.js JSON.parse -> JSON.stringify
            // (identical to Host direct-ifc.ts reading ifc-direct.json and re-serializing to Pe.Space.Runner).
            var wireJson = JsonConvert.SerializeObject(man, WireSettings);
            var psi = new ProcessStartInfo("node") {
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            psi.ArgumentList.Add("-e");
            psi.ArgumentList.Add("const fs=require('fs');const o=JSON.parse(fs.readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(o));");
            using var nodeProc = Process.Start(psi)!;
            nodeProc.StandardInput.Write(wireJson);
            nodeProc.StandardInput.Close();
            var roundtrippedJson = nodeProc.StandardOutput.ReadToEnd();
            nodeProc.WaitForExit(10_000);
            Assert.That(nodeProc.ExitCode, Is.EqualTo(0), nodeProc.StandardError.ReadToEnd());

            var roundtrippedMan = JsonConvert.DeserializeObject<IfcDirectStagingManifest>(roundtrippedJson, WireSettings)!;
            var rUnchanged = IfcDirectReconciler.Execute(snap, chunks, new ReconcileIfcDirectRequest(roundtrippedMan), null, null);
            Assert.That(rUnchanged.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled),
                $"Unchanged file with real 64-bit .NET ticks must survive JS JSON roundtrip without precision loss (got {rUnchanged.ReconcileIfcDirect.FallbackReason}).");

            // Zero ticks must NEVER disable staleness checks!
            var zeroTicksJson = System.Text.RegularExpressions.Regex.Replace(
                wireJson,
                "\"fileLastWriteUtcTicks\":\\s*(?:\"[^\"]*\"|\\d+)",
                "\"fileLastWriteUtcTicks\":\"0\"");
            var zeroTicksMan = JsonConvert.DeserializeObject<IfcDirectStagingManifest>(zeroTicksJson, WireSettings)!;
            var rZero = IfcDirectReconciler.Execute(snap, chunks, new ReconcileIfcDirectRequest(zeroTicksMan), null, null);
            Assert.That(rZero.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Zero FileLastWriteUtcTicks must be refused (never disable staleness checks).");
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void Review3Repro_F2_CrossAxisTolerance_FailClosed() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-r3-f2-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var scope = new Aabb(-2, -2, -2, 1_000_050, 20, 20);
            // R3-2: Large X coordinate (~1,000,000 ft) MUST NOT inflate Z tolerance to admit a 1.5 ft Z error!
            var farBeamIfc = Path.Combine(tempDir, "far-beam.ifc");
            File.WriteAllText(farBeamIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_FAR_BEAM_00000001", 1_000_000, 0, 0, 1_000_004, 2, 2)), new UTF8Encoding(false));
            var (snapFar, chunksFar, manFar) = BuildRevitPendingCapture(farBeamIfc, scope,
                [("G1_FAR_BEAM_00000001", 101, "rvt-far-1", "Structural Framing", new Aabb(1_000_000, 0, 1.5, 1_000_004, 2, 3.5), false)],
                [("link-far", Frame3.Identity)]);
            var rFar = IfcDirectReconciler.Execute(snapFar, chunksFar, new ReconcileIfcDirectRequest(manFar), null, null);
            Assert.That(rFar.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Large X coordinate must NEVER inflate Z-axis precision to admit a 1.5 ft Z error.");
            Assert.That(rFar.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-frame-mismatch"));
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void Review3Repro_F3_SourceIdentityBindingMismatch_FailClosed() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-r3-f3-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var scope = new Aabb(-2, -2, -2, 20, 20, 20);
            // R3-3: Mismatched SourceIndex, LinkInstanceId, or LinkRevitVersion against native source MUST fail closed!
            var okBeamIfc = Path.Combine(tempDir, "ok-beam.ifc");
            File.WriteAllText(okBeamIfc, StepEnvelope(FootUnit,
                PolygonalBox(20, "IFCBEAM", "G1_ID_CHECK_00000001", 0, 0, 5, 4, 2, 7)), new UTF8Encoding(false));
            var beamBox = new Aabb(0, 0, 5, 4, 2, 7);
            var (snapId, chunksId, manId) = BuildRevitPendingCapture(okBeamIfc, scope,
                [("G1_ID_CHECK_00000001", 102, "rvt-id-1", "Structural Framing", beamBox, false)],
                [("link-id", Frame3.Identity)]);

            var badSourceIndex = manId with { Sources = [manId.Sources[0] with { SourceIndex = 99 }] };
            var rBadIdx = IfcDirectReconciler.Execute(snapId, chunksId, new ReconcileIfcDirectRequest(badSourceIndex), null, null);
            Assert.That(rBadIdx.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Mismatched SourceIndex must fail closed.");

            var badInstanceId = manId with { Sources = [manId.Sources[0] with { LinkInstanceId = 999999 }] };
            var rBadInst = IfcDirectReconciler.Execute(snapId, chunksId, new ReconcileIfcDirectRequest(badInstanceId), null, null);
            Assert.That(rBadInst.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Mismatched LinkInstanceId must fail closed.");

            var badVersion = manId with { Sources = [manId.Sources[0] with { LinkRevitVersion = "wrong-revit-version" }] };
            var rBadVer = IfcDirectReconciler.Execute(snapId, chunksId, new ReconcileIfcDirectRequest(badVersion), null, null);
            Assert.That(rBadVer.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Mismatched LinkRevitVersion must fail closed.");

            // Complete-inventory duplicate native IFC_GUID check: BOTH first and second element are excluded!
            var ambiguous = IfcDirectReconciler.FindAmbiguousNativeIfcGuids([
                (1001L, "G1_DUP_NATIVE_000001"),
                (1002L, "G1_UNIQ_NATIVE_00001"),
                (1003L, "G1_DUP_NATIVE_000001"), // second occurrence outside slice/scope still revokes first!
                (1004L, null),
            ]);
            Assert.That(ambiguous.Contains("G1_DUP_NATIVE_000001"), Is.True, "Duplicate native IFC_GUID must exclude first and subsequent elements.");
            Assert.That(ambiguous.Contains("G1_UNIQ_NATIVE_00001"), Is.False);
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void Review3Repro_F4_SameLengthExternalReplacement_FailClosed() {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-r3-f4-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try {
            var scope = new Aabb(-2, -2, -2, 20, 20, 20);
            // R3-4: Same-length external file content replacement (with preserved mtime!) during extraction MUST fail closed!
            var swapIfc = Path.Combine(tempDir, "same-len-swap.ifc");
            var originalContent =
                "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('c.ifc','2026-12-19',(''),(''),'','','');\n" +
                "FILE_SCHEMA(('IFC2X3'));\nENDSEC;\nDATA;\n" + MeterUnit +
                "#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.0,1.0);\n" +
                "#11=IFCDIRECTION((0.,0.,1.));\n" +
                "#12=IFCEXTRUDEDAREASOLID(#10,$,#11,2.0);\n" +
                "#13=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#12));\n" +
                "#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));\n" +
                "#15=IFCWALL('G1_SWAP_WALL_0000001',$,'A',$,$,$,#14,$);\n" +
                "ENDSEC;\nEND-ISO-10303-21;\n";
            var replacedSameLenContent = originalContent.Replace("'A'", "'B'");
            Assert.That(replacedSameLenContent.Length, Is.EqualTo(originalContent.Length));
            var origBytes = Encoding.UTF8.GetBytes(originalContent);
            File.WriteAllBytes(swapIfc, origBytes);
            var origWriteUtc = new FileInfo(swapIfc).LastWriteTimeUtc;
            var origSha = SpaceGeometryChunkCodec.ComputeSha256Hex(origBytes);
            var wallBox = new Aabb(0, 0, 0, 3.28084, 3.28084, 6.56168);
            var wallKey = new ObservationKey("ifc-helper", "G1_SWAP_WALL_0000001", IfcDirectReconciler.SourceVersionFor(origSha), RepresentationKind.IfcDirectMesh);
            var wallTris = SolidBoxTris(wallBox);
            var wallRow = new PrimRow(0, 0, "ifc:G1_SWAP_WALL_0000001", "Walls", PrimKind.Solid, wallBox, wallTris.Length);
            var wallChunk = SpaceGeometryChunkCodec.Encode(wallKey, "Walls", [wallRow], wallTris, GeometryCoordinatePrecision.Float32);
            var (snapSwap, chunksSwap, manSwap) = BuildRevitPendingCapture(swapIfc, scope,
                [("G1_SWAP_WALL_0000001", 103, "rvt-swap-1", "Walls", wallBox, false)],
                [("link-swap", Frame3.Identity)]);

            var rSwap = IfcDirectReconciler.Execute(snapSwap, chunksSwap, new ReconcileIfcDirectRequest(manSwap),
                invokeHelper: (_, sha, _, _, _, _) => {
                    // Simulate same-length replacement preserving mtime while helper runs!
                    File.WriteAllBytes(swapIfc, Encoding.UTF8.GetBytes(replacedSameLenContent));
                    File.SetLastWriteTimeUtc(swapIfc, origWriteUtc);
                    return new IfcHelperResult(true, null, null,
                        new IfcHelperOutput("pe-ifc-helper/1", "0.9.0", sha, origBytes.LongLength, "IFC2X3",
                            false, 1, 1, 100, 1, 1, 1, [],
                            [new IfcHelperElement("G1_SWAP_WALL_0000001", "IfcWall", "Walls", HeightRole.None, wallBox, 12, wallChunk.Ref.Sha256, wallChunk.Bytes.LongLength)],
                            [], new Dictionary<string, byte[]> { [wallChunk.Ref.Sha256] = wallChunk.Bytes },
                            MesherLinearDeflectionFt: 0.001 / 0.3048), 5);
                },
                stageSnapshot: (s, c) => new SpaceStagingReceipt("00000000000000000000000000000001", new SpaceStagedFile("s", 1), [], null));
            Assert.That(rSwap.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback),
                "Same-length file content replacement during extraction must fail closed with ifc-file-changed.");
            Assert.That(rSwap.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-file-changed"));
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    [Test]
    public void SpaceRunnerServe_ReconcilesRealFastPathHelperDuplicateAndOversizeWithoutEnvExecutableOrPathLeak() {
        var runnerDll = FindSpaceRunnerDll();
        Assert.That(File.Exists(runnerDll), Is.True, $"Build Pe.Space.Runner first: {runnerDll}");

        var repoRoot = FindRepoRoot();
        var stagedPython = Path.Combine(repoRoot, ".artifacts", "publish", "installer", "ifc-helper-linux", "python", "bin", "python3");
        var stagedScript = Path.Combine(repoRoot, ".artifacts", "publish", "installer", "ifc-helper-linux", "pe_ifc_helper.py");
        Assert.That(File.Exists(stagedPython), Is.True, $"Stage Linux helper first: {stagedPython}");
        Assert.That(File.Exists(stagedScript), Is.True, $"Stage Linux helper first: {stagedScript}");

        var tempDir = Path.Combine(Path.GetTempPath(), $"pe-g1-runner-e2e-{Guid.NewGuid():N}");
        var stagingRoot = Path.Combine(tempDir, "staging");
        Directory.CreateDirectory(stagingRoot);
        try {
            // 1) Without --ifc-helper and WITH PE_IFC_HELPER_PATH=/bin/echo -> Runner MUST ignore env var & return ifc-helper-unavailable!
            var constructiveIfc = Path.Combine(tempDir, "constructive-env-test.ifc");
            File.WriteAllText(constructiveIfc,
                "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');\nFILE_NAME('c.ifc','2026-12-19',(''),(''),'','','');\n" +
                "FILE_SCHEMA(('IFC2X3'));\nENDSEC;\nDATA;\n" + MeterUnit +
                "#5=IFCCARTESIANPOINT((0.,0.,0.));\n#6=IFCDIRECTION((0.,0.,1.));\n#7=IFCDIRECTION((1.,0.,0.));\n#8=IFCAXIS2PLACEMENT3D(#5,#6,#7);\n" +
                "#9=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#8,$);\n" +
                "#4=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#9),#3);\n" +
                "#20=IFCCARTESIANPOINT((0.,0.));\n#21=IFCAXIS2PLACEMENT2D(#20,$);\n" +
                "#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,#21,1.0,1.0);\n" +
                "#12=IFCEXTRUDEDAREASOLID(#10,#8,#6,2.0);\n" +
                "#13=IFCSHAPEREPRESENTATION(#9,'Body','SweptSolid',(#12));\n" +
                "#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));\n#17=IFCLOCALPLACEMENT($,#8);\n" +
                "#15=IFCWALL('G1_ENV_WALL_00000001',$,'W',$,$,#17,#14,$);\n" +
                "ENDSEC;\nEND-ISO-10303-21;\n", new UTF8Encoding(false));

            var envScope = new Aabb(-10, -10, -10, 20, 20, 20);
            var (envSnap, envChunks, envMan) = BuildRevitPendingCapture(constructiveIfc, envScope,
                [("G1_ENV_WALL_00000001", 501, "rvt-env-w1", "Walls", new Aabb(-1.64042, -1.64042, 0, 1.64042, 1.64042, 6.56168), false)],
                [("link-env", Frame3.Identity)]);

            using (var noHelperProc = StartRunnerServe(runnerDll, stagingRoot, helperArgs: null,
                envOverrides: new Dictionary<string, string> { ["PE_IFC_HELPER_PATH"] = "/bin/echo" })) {
                var rNoHelper = SendFrame(noHelperProc,
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, envSnap,
                        new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                            ReconcileIfcDirect: new ReconcileIfcDirectRequest(envMan, DeadlineSeconds: 10, Threads: 1))),
                    envChunks);
                Assert.That(rNoHelper.Status, Is.EqualTo(SpaceReplayStatus.Answered));
                Assert.That(rNoHelper.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
                Assert.That(rNoHelper.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-unavailable"));
                Assert.That(JsonConvert.SerializeObject(rNoHelper, WireSettings), Does.Not.Contain(constructiveIfc));

                noHelperProc.StandardInput.Close();
                Assert.That(noHelperProc.WaitForExit(5000), Is.True);
                Assert.That(noHelperProc.ExitCode, Is.EqualTo(0));
            }

            // 2) With real staged Python -I helper:
            //    a) Duplicate GlobalId inside constructive IFC2x3 -> pe_ifc_helper.py MUST report duplicateGlobalIds & fall back (ifc-duplicate-guid)!
            //    b) Partial constructive IFC2x3 (1 valid wall + 1 empty-body wall, NO timeout) -> MUST fall back (ifc-elements-missing)!
            var dupConstrIfc = Path.Combine(tempDir, "dup-constructive.ifc");
            File.WriteAllText(dupConstrIfc,
                "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');\nFILE_NAME('d.ifc','2026-12-19',(''),(''),'','','');\n" +
                "FILE_SCHEMA(('IFC2X3'));\nENDSEC;\nDATA;\n" + MeterUnit +
                "#5=IFCCARTESIANPOINT((0.,0.,0.));\n#6=IFCDIRECTION((0.,0.,1.));\n#7=IFCDIRECTION((1.,0.,0.));\n#8=IFCAXIS2PLACEMENT3D(#5,#6,#7);\n" +
                "#9=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#8,$);\n" +
                "#4=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#9),#3);\n" +
                "#20=IFCCARTESIANPOINT((0.,0.));\n#21=IFCAXIS2PLACEMENT2D(#20,$);\n" +
                "#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,#21,1.0,1.0);\n" +
                "#12=IFCEXTRUDEDAREASOLID(#10,#8,#6,2.0);\n" +
                "#13=IFCSHAPEREPRESENTATION(#9,'Body','SweptSolid',(#12));\n" +
                "#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));\n#17=IFCLOCALPLACEMENT($,#8);\n" +
                "#15=IFCWALL('G1_PY_DUP_WALL_00001',$,'W1',$,$,#17,#14,$);\n" +
                "#16=IFCWALL('G1_PY_DUP_WALL_00001',$,'W2',$,$,#17,#14,$);\n" +
                "ENDSEC;\nEND-ISO-10303-21;\n", new UTF8Encoding(false));

            var partialConstrIfc = Path.Combine(tempDir, "partial-constructive.ifc");
            File.WriteAllText(partialConstrIfc,
                "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');\nFILE_NAME('p.ifc','2026-12-19',(''),(''),'','','');\n" +
                "FILE_SCHEMA(('IFC2X3'));\nENDSEC;\nDATA;\n" + MeterUnit +
                "#5=IFCCARTESIANPOINT((0.,0.,0.));\n#6=IFCDIRECTION((0.,0.,1.));\n#7=IFCDIRECTION((1.,0.,0.));\n#8=IFCAXIS2PLACEMENT3D(#5,#6,#7);\n" +
                "#9=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#8,$);\n" +
                "#4=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#9),#3);\n" +
                "#20=IFCCARTESIANPOINT((0.,0.));\n#21=IFCAXIS2PLACEMENT2D(#20,$);\n" +
                "#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,#21,1.0,1.0);\n" +
                "#12=IFCEXTRUDEDAREASOLID(#10,#8,#6,2.0);\n" +
                "#13=IFCSHAPEREPRESENTATION(#9,'Body','SweptSolid',(#12));\n" +
                "#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));\n#17=IFCLOCALPLACEMENT($,#8);\n" +
                "#15=IFCWALL('G1_GOOD_WALL_0000001',$,'Good',$,$,#17,#14,$);\n" +
                "#22=IFCSHAPEREPRESENTATION(#9,'Body','SweptSolid',());\n#23=IFCPRODUCTDEFINITIONSHAPE($,$,(#22));\n" +
                "#16=IFCWALL('G1_EMPTY_WALL_000002',$,'Empty',$,$,#17,#23,$);\n" +
                "ENDSEC;\nEND-ISO-10303-21;\n", new UTF8Encoding(false));

            using var proc = StartRunnerServe(runnerDll, stagingRoot, helperArgs: [stagedPython, "-I", stagedScript]);

            // 2a. Real Python helper duplicate GlobalId falsifier!
            var (dupSnap, dupChunks, dupMan) = BuildRevitPendingCapture(dupConstrIfc, envScope,
                [("G1_PY_DUP_WALL_00001", 601, "rvt-dup-1", "Walls", new Aabb(-1.64042, -1.64042, 0, 1.64042, 1.64042, 6.56168), false)],
                [("link-dup", Frame3.Identity)]);
            var rPyDup = SendFrame(proc,
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, dupSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                        ReconcileIfcDirect: new ReconcileIfcDirectRequest(dupMan, DeadlineSeconds: 15, Threads: 1))),
                dupChunks);
            Assert.That(rPyDup.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rPyDup.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-duplicate-guid"));

            // 2b. Real Python helper partial missing wall falsifier!
            var (partSnap, partChunks, partMan) = BuildRevitPendingCapture(partialConstrIfc, envScope,
                [("G1_GOOD_WALL_0000001", 602, "rvt-good-1", "Walls", new Aabb(-1.64042, -1.64042, 0, 1.64042, 1.64042, 6.56168), false),
                 ("G1_EMPTY_WALL_000002", 603, "rvt-empty-2", "Walls", new Aabb(0, 0, 0, 1, 1, 1), false)],
                [("link-part", Frame3.Identity)]);
            var rPyPart = SendFrame(proc,
                new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, partSnap,
                    new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                        ReconcileIfcDirect: new ReconcileIfcDirectRequest(partMan, DeadlineSeconds: 15, Threads: 1))),
                partChunks);
            Assert.That(rPyPart.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
            Assert.That(rPyPart.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-helper-partial"));

            // 3) Real private corpus files when present on this host: p02-f01 (C# fast), p05-f05 (IfcOpenShell helper), p09-f27 (size cap).
            var cacheRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "pe-ifc-reader-20261218");
            var p02Path = Path.Combine(cacheRoot, "portfolio", "p02-f01.ifc");
            var p05Path = Path.Combine(cacheRoot, "portfolio", "p05-f05.ifc");
            var p09Path = Path.Combine(cacheRoot, "portfolio", "p09-f27.ifc");

            if (File.Exists(p02Path)) {
                var parsedP02 = IfcFastReader.Parse(File.ReadAllBytes(p02Path), threads: 4);
                var sampleP02 = parsedP02.Elements.Take(8).Select((e, i) =>
                    (e.GlobalId, 7000L + i, $"rvt-p02-{i}", e.Category, e.LocalBox, i == 0)).ToArray();
                var p02Scope = new Aabb(-10000, -10000, -10000, 10000, 10000, 10000);
                var (p02Snap, p02Chunks, p02Man) = BuildRevitPendingCapture(p02Path, p02Scope, sampleP02, [("link-p02", Frame3.Identity)]);
                var rP02 = SendFrame(proc,
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, p02Snap,
                        new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                            ReconcileIfcDirect: new ReconcileIfcDirectRequest(p02Man, DeadlineSeconds: 20, Threads: 4))),
                    p02Chunks);
                Assert.That(rP02.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled), rP02.ReconcileIfcDirect.FallbackReason);
                Assert.That(rP02.ReconcileIfcDirect.Sources[0].Route, Is.EqualTo(IfcIngestRoute.CSharpFast));
                Assert.That(rP02.ReconcileIfcDirect.Sources[0].HelperMs, Is.EqualTo(0));
                Assert.That(rP02.ReconcileIfcDirect.Sources[0].ReconciledElements, Is.EqualTo(8));
                Assert.That(JsonConvert.SerializeObject(rP02, WireSettings), Does.Not.Contain(p02Path));

                var stagedDir = Path.Combine(stagingRoot, rP02.ReconcileIfcDirect.Staging!.Token);
                var recSnap = JsonConvert.DeserializeObject<SpaceObservationSnapshot>(
                    File.ReadAllText(Path.Combine(stagedDir, "snapshot.json")), WireSettings)!;
                var recChunks = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
                foreach (var c in rP02.ReconcileIfcDirect.Staging.Chunks)
                    recChunks[c.Sha256] = File.ReadAllBytes(Path.Combine(stagedDir, "chunks", $"{c.Sha256}.pesg"));
                var sceneP02 = SendFrame(proc,
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, recSnap,
                        new SpaceReplayQuestion(SpaceReplayQuestionKind.Scene,
                            Scene: new SceneReplayRequest([], 0, SceneContextRepresentation.Meshes, Bounds: p02Scope))),
                    recChunks);
                Assert.That(sceneP02.Status, Is.EqualTo(SpaceReplayStatus.Answered), sceneP02.Gap?.Reason);
                Assert.That(sceneP02.Scene!.Artifact.Scene.Completeness.Class, Is.EqualTo(SceneCompletenessClass.DirectIfc));
                Assert.That(sceneP02.Scene.Artifact.Scene.Completeness.DirectIfc, Is.True);
                Assert.That(sceneP02.Scene.Artifact.Scene.Elements, Is.EqualTo(9)); // 1 host + 8 IFC link
            }

            if (File.Exists(p05Path)) {
                var helperProbe = RunHelperProbe(stagedPython, stagedScript, p05Path, tempDir);
                var sampleP05 = helperProbe.Take(6).Select((e, i) =>
                    (e.GlobalId, 8000L + i, $"rvt-p05-{i}", e.Category, e.LocalBox, i == 0)).ToArray();
                var p05Scope = new Aabb(-10000, -10000, -10000, 10000, 10000, 10000);
                var (p05Snap, p05Chunks, p05Man) = BuildRevitPendingCapture(p05Path, p05Scope, sampleP05, [("link-p05", Frame3.Identity)]);
                var rP05 = SendFrame(proc,
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, p05Snap,
                        new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                            ReconcileIfcDirect: new ReconcileIfcDirectRequest(p05Man, DeadlineSeconds: 25, Threads: 4))),
                    p05Chunks);
                Assert.That(rP05.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.Reconciled), rP05.ReconcileIfcDirect.FallbackReason);
                Assert.That(rP05.ReconcileIfcDirect.Sources[0].Route, Is.EqualTo(IfcIngestRoute.IfcOpenShellHelper));
                Assert.That(rP05.ReconcileIfcDirect.Sources[0].HelperVersion, Does.Contain("pe-ifc-helper/1"));
                Assert.That(rP05.ReconcileIfcDirect.Sources[0].ReconciledElements, Is.EqualTo(6));
                Assert.That(JsonConvert.SerializeObject(rP05, WireSettings), Does.Not.Contain(p05Path));
            }

            if (File.Exists(p09Path)) {
                var p09Scope = new Aabb(-100, -100, -100, 100, 100, 100);
                var (p09Snap, p09Chunks, p09Man) = BuildRevitPendingCapture(p09Path, p09Scope,
                    [("G1_OVERSIZE_DUMMY_01", 9001, "rvt-p09-1", "Walls", new Aabb(0, 0, 0, 1, 1, 1), false)],
                    [("link-p09", Frame3.Identity)]);
                var rP09 = SendFrame(proc,
                    new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, p09Snap,
                        new SpaceReplayQuestion(SpaceReplayQuestionKind.ReconcileIfcDirect,
                            ReconcileIfcDirect: new ReconcileIfcDirectRequest(p09Man, DeadlineSeconds: 15, Threads: 4))),
                    p09Chunks);
                Assert.That(rP09.ReconcileIfcDirect!.Status, Is.EqualTo(ReconcileIfcDirectStatus.NativeFallback));
                Assert.That(rP09.ReconcileIfcDirect.FallbackReason, Is.EqualTo("ifc-size-exceeds-helper-cap"));
                Assert.That(JsonConvert.SerializeObject(rP09, WireSettings), Does.Not.Contain(p09Path));
            }

            proc.StandardInput.Close();
            Assert.That(proc.WaitForExit(5000), Is.True);
            Assert.That(proc.ExitCode, Is.EqualTo(0));

            // Verify helper scratch root (.ifc-helper) has ZERO leftover run folders!
            var helperScratch = Path.Combine(stagingRoot, ".ifc-helper");
            if (Directory.Exists(helperScratch))
                Assert.That(Directory.GetDirectories(helperScratch), Is.Empty, "Helper scratch dirs must be cleaned up.");
        } finally {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static List<(string GlobalId, string Category, Aabb LocalBox)> RunHelperProbe(
        string pythonExe, string scriptPath, string ifcPath, string workRoot) {
        var outDir = Path.Combine(workRoot, "probe-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(outDir);
        var psi = new ProcessStartInfo(pythonExe) {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("-I");
        psi.ArgumentList.Add(scriptPath);
        psi.ArgumentList.Add("--ifc"); psi.ArgumentList.Add(ifcPath);
        psi.ArgumentList.Add("--out-dir"); psi.ArgumentList.Add(outDir);
        psi.ArgumentList.Add("--threads"); psi.ArgumentList.Add("4");
        psi.ArgumentList.Add("--timeout-seconds"); psi.ArgumentList.Add("25");
        using var p = Process.Start(psi)!;
        p.WaitForExit(30_000);
        Assert.That(p.ExitCode, Is.EqualTo(0), p.StandardError.ReadToEnd());
        var manifest = JsonConvert.DeserializeObject<Newtonsoft.Json.Linq.JObject>(
            File.ReadAllText(Path.Combine(outDir, "manifest.json")))!;
        var list = new List<(string, string, Aabb)>();
        foreach (var el in manifest["elements"]!) {
            var b = el["localBox"]!.Select(x => (double)x).ToArray();
            list.Add(((string)el["globalId"]!, (string)el["category"]!, new Aabb(b[0], b[1], b[2], b[3], b[4], b[5])));
        }
        return list;
    }

    private static string FindRepoRoot() {
        var dir = new DirectoryInfo(TestContext.CurrentContext.TestDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "product.payloads.json")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new DirectoryNotFoundException("Could not locate repo root.");
    }

    private static string FindSpaceRunnerDll() {
        var root = FindRepoRoot();
        var rel = Path.Combine(root, "dotnet", "Pe.Space.Runner", "bin", "Release", "net8.0", "Pe.Space.Runner.dll");
        return File.Exists(rel)
            ? rel
            : Path.Combine(root, "dotnet", "Pe.Space.Runner", "bin", "Debug", "net8.0", "Pe.Space.Runner.dll");
    }

    private static Process StartRunnerServe(
        string runnerDll,
        string stagingRoot,
        string[]? helperArgs,
        IReadOnlyDictionary<string, string>? envOverrides = null
    ) {
        var psi = new ProcessStartInfo("dotnet") {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(runnerDll);
        psi.ArgumentList.Add("--serve");
        psi.ArgumentList.Add("--staging-root");
        psi.ArgumentList.Add(stagingRoot);
        if (helperArgs is { Length: > 0 }) {
            psi.ArgumentList.Add("--ifc-helper");
            psi.ArgumentList.Add(helperArgs[0]);
            for (var i = 1; i < helperArgs.Length; i++) {
                psi.ArgumentList.Add("--ifc-helper-arg");
                psi.ArgumentList.Add(helperArgs[i]);
            }
        }
        if (envOverrides is not null) {
            foreach (var kv in envOverrides)
                psi.Environment[kv.Key] = kv.Value;
        }
        return Process.Start(psi) ?? throw new InvalidOperationException("Failed to launch Pe.Space.Runner.");
    }

    private static SpaceReplayResponse SendFrame(Process proc, SpaceReplayRequest request, IReadOnlyDictionary<string, byte[]> chunks) {
        var stdin = proc.StandardInput.BaseStream;
        var stdout = proc.StandardOutput.BaseStream;
        var jsonBytes = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(request, WireSettings));
        Span<byte> hdr = stackalloc byte[12];
        hdr[0] = (byte)'P'; hdr[1] = (byte)'E'; hdr[2] = (byte)'S'; hdr[3] = (byte)'R';
        BinaryPrimitives.WriteUInt32LittleEndian(hdr.Slice(4, 4), SpaceReplayProtocol.SchemaVersion);
        BinaryPrimitives.WriteUInt32LittleEndian(hdr.Slice(8, 4), (uint)jsonBytes.Length);
        stdin.Write(hdr);
        stdin.Write(jsonBytes, 0, jsonBytes.Length);

        Span<byte> u32 = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)chunks.Count);
        stdin.Write(u32);
        foreach (var kv in chunks) {
            var shaBytes = Encoding.ASCII.GetBytes(kv.Key.ToLowerInvariant());
            BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)shaBytes.Length);
            stdin.Write(u32);
            stdin.Write(shaBytes, 0, shaBytes.Length);
            BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)kv.Value.Length);
            stdin.Write(u32);
            stdin.Write(kv.Value, 0, kv.Value.Length);
        }
        stdin.Flush();

        ReadExact(stdout, hdr);
        Assert.That(Encoding.ASCII.GetString(hdr.Slice(0, 4)), Is.EqualTo("PESR"));
        var respLen = BinaryPrimitives.ReadUInt32LittleEndian(hdr.Slice(8, 4));
        var respBytes = new byte[respLen];
        ReadExact(stdout, respBytes);
        ReadExact(stdout, u32);
        return JsonConvert.DeserializeObject<SpaceReplayResponse>(Encoding.UTF8.GetString(respBytes), WireSettings)!;
    }

    private static void ReadExact(Stream stream, Span<byte> buffer) {
        var offset = 0;
        while (offset < buffer.Length) {
            var read = stream.Read(buffer.Slice(offset));
            if (read == 0) throw new EndOfStreamException("Unexpected EOF from Pe.Space.Runner stdout.");
            offset += read;
        }
    }
}
