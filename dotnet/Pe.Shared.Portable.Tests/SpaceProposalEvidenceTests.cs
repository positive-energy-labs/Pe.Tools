using System.Buffers.Binary;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Shared.Portable.Tests;

/// <summary>Proposal identity, unresolvable edits, coverage honesty and the strict runner wire.</summary>
[TestFixture]
public sealed class SpaceProposalEvidenceTests {
    // 90 degrees about Z (+X -> +Y) translated to (24, 14, 0); the sibling is translated only.
    private static readonly double[] RotatedLink = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 24, 14, 0, 1];
    private static readonly SourceObservation LinkA = ProposalFixture.LinkObs("inst-a", RotatedLink);
    private static readonly SourceObservation LinkB = ProposalFixture.LinkObs("inst-b", ProposalFixture.Translate(30, 0, 0));
    private static readonly EncodedGeometryChunk Beam = ProposalFixture.Solid("link-doc", 501, "beam-1", new(0, 0, 2, 1, 6, 4), "Structural Framing");

    private static (SpaceObservationSnapshot Snapshot, Dictionary<string, byte[]> Chunks) TwoPlacements() =>
        ProposalFixture.Snapshot([ProposalFixture.HostObs(), LinkA, LinkB], [
            new PlacedSourceSnapshot(0, SourceKind.Host, ProposalFixture.Host, "host-doc", []),
            new PlacedSourceSnapshot(1, SourceKind.RevitLink, LinkA.Placement, "link-doc", [ProposalFixture.Acquired(501, "beam-1", Beam)], 9001),
            new PlacedSourceSnapshot(2, SourceKind.RevitLink, LinkB.Placement, "link-doc", [ProposalFixture.Acquired(501, "beam-1", Beam)], 9002)
        ], [Beam, Beam]);

    private static readonly SpaceReplayQuestion Everything = new(SpaceReplayQuestionKind.Corridor,
        Corridor: new CorridorQueryRequest([0, 0, 1, 60, 30, 11]));

    [Test]
    public void AnEditOnOnePlacementLeavesTheSiblingPlacementOfTheSameLinkedElementUntouched() {
        var (snapshot, chunks) = TwoPlacements();
        Assert.That(snapshot.Chunks, Has.Count.EqualTo(1), "both placements share one source-local chunk");
        var observed = ProposalFixture.Ask(Everything, null, (snapshot, chunks)).Corridor!.Obstacles;
        Assert.That(observed.Single(o => o.Handle.LinkInstanceUniqueId == "inst-a").Box, Is.EqualTo(new Aabb(18, 14, 2, 24, 15, 4)));

        // Move beam-1 through placement A only: the rigid host delta lands exactly, through the rotated link frame.
        var move = new SpaceProposals([new SpaceProposalEdit("move-beam", SpaceProposalEditKind.Move,
            new SpaceProposalSubject(LinkA.Placement, "beam-1"), ProposalFixture.Translate(0, -10, 0))]);
        var moved = ProposalFixture.Ask(Everything, move, (snapshot, chunks)).Corridor!.Obstacles;
        var a = moved.Single(o => o.Handle.LinkInstanceUniqueId == "inst-a");
        var b = moved.Single(o => o.Handle.LinkInstanceUniqueId == "inst-b");
        Assert.That((a.Handle.UniqueId, a.Handle.Proposal, a.Placement), Is.EqualTo(("beam-1", (string?)"move-beam", LinkA.Placement)));
        foreach (var (actual, expected) in new[] { a.Box.MinX, a.Box.MinY, a.Box.MinZ, a.Box.MaxX, a.Box.MaxY, a.Box.MaxZ }
                     .Zip(new double[] { 18, 4, 2, 24, 5, 4 }))
            Assert.That(actual, Is.EqualTo(expected).Within(1e-9));
        Assert.That((b.Handle.Proposal, b.Box), Is.EqualTo(((string?)null, new Aabb(30, 0, 2, 31, 6, 4))), "sibling placement untouched");

        // Remove through placement B only: A's observed beam stays, B's vanishes.
        var remove = new SpaceProposals([new SpaceProposalEdit("drop-b", SpaceProposalEditKind.Remove, new SpaceProposalSubject(LinkB.Placement, "beam-1"))]);
        var removed = ProposalFixture.Ask(Everything, remove, (snapshot, chunks)).Corridor!.Obstacles;
        Assert.That(removed.Select(o => (o.Handle.LinkInstanceUniqueId, o.Handle.Proposal)), Is.EqualTo(new[] { ("inst-a", (string?)null) }));
    }

    [Test]
    public void UnresolvableEditsAreNamedGapsNeverSilentlySkipped() {
        var deferred = new PlacedElementRef(103, "vav-1", null, AcquisitionOutcome.Deferred, AcquisitionReason.Budget, new Aabb(50, 2, 4, 51, 3, 5));
        var world = ProposalFixture.Snapshot([ProposalFixture.HostObs()], [new PlacedSourceSnapshot(0, SourceKind.Host, ProposalFixture.Host, "host-doc", [
            ProposalFixture.Acquired(101, "fan-1", ProposalFixture.Fan), deferred
        ])], [ProposalFixture.Fan]);
        var question = new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([0, 0, 1, 40, 30, 11]));
        SpaceReplayGap Refuse(params SpaceProposalEdit[] edits) {
            var response = ProposalFixture.Ask(question, new SpaceProposals(edits), world);
            Assert.That(response.Status, Is.EqualTo(SpaceReplayStatus.Gap));
            Assert.That(response.Provenance.ProposalsSha256, Is.EqualTo(new SpaceProposals(edits).Sha256()), "gaps echo the digest too");
            return response.Gap!;
        }

        var absent = Refuse(new SpaceProposalEdit("ghost", SpaceProposalEditKind.Remove, new SpaceProposalSubject(ProposalFixture.Host, "fan-9")));
        Assert.That((absent.Kind, absent.Proposal, absent.SubjectUniqueId), Is.EqualTo((SpaceReplayGapKind.ProposalUnresolved, (string?)"ghost", (string?)"fan-9")));
        Assert.That(absent.NeededFocus!.Subjects.Single(), Is.EqualTo(new SubjectExclusion("host-doc", ProposalFixture.Host, "fan-9")));

        var wrongPlacement = Refuse(new SpaceProposalEdit("wrong-link", SpaceProposalEditKind.Remove,
            new SpaceProposalSubject(new Placement("host-doc", "inst-a"), "fan-1")));
        Assert.That((wrongPlacement.Kind, wrongPlacement.Proposal), Is.EqualTo((SpaceReplayGapKind.ProposalUnresolved, (string?)"wrong-link")),
            "a UniqueId alone never resolves an edit");

        var notAcquired = Refuse(new SpaceProposalEdit("drop-vav", SpaceProposalEditKind.Remove, new SpaceProposalSubject(ProposalFixture.Host, "vav-1")));
        Assert.That((notAcquired.Kind, notAcquired.Proposal), Is.EqualTo((SpaceReplayGapKind.ProposalUnresolved, (string?)"drop-vav")));
        Assert.That(notAcquired.Reason, Does.Contain("not acquired"));

        var scaled = Refuse(new SpaceProposalEdit("stretch", SpaceProposalEditKind.Move, new SpaceProposalSubject(ProposalFixture.Host, "fan-1"),
            [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
        var mirrored = Refuse(new SpaceProposalEdit("mirror", SpaceProposalEditKind.Move, new SpaceProposalSubject(ProposalFixture.Host, "fan-1"),
            [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
        Assert.That(new[] { (scaled.Kind, scaled.Proposal), (mirrored.Kind, mirrored.Proposal) }, Is.EqualTo(new[] {
            (SpaceReplayGapKind.ProposalUnresolved, (string?)"stretch"), (SpaceReplayGapKind.ProposalUnresolved, (string?)"mirror")
        }));

        // A malformed set is refused before evidence is read, naming the offending edit.
        var pipe = ProposalFixture.RoundRun("Pipes", [1, 1, 5], [9, 1, 5], 0.5);
        var duplicateId = Refuse(new SpaceProposalEdit("p", SpaceProposalEditKind.Add, Shape: pipe), new SpaceProposalEdit("p", SpaceProposalEditKind.Add, Shape: pipe));
        var doubleTarget = Refuse(
            new SpaceProposalEdit("one", SpaceProposalEditKind.Remove, new SpaceProposalSubject(ProposalFixture.Host, "fan-1")),
            new SpaceProposalEdit("two", SpaceProposalEditKind.Move, new SpaceProposalSubject(ProposalFixture.Host, "fan-1"), ProposalFixture.Translate(1, 0, 0)));
        var addWithSubject = Refuse(new SpaceProposalEdit("bad-add", SpaceProposalEditKind.Add, new SpaceProposalSubject(ProposalFixture.Host, "fan-1"), Shape: pipe));
        var tiltedUp = Refuse(new SpaceProposalEdit("bad-rect", SpaceProposalEditKind.Add, Shape: new SpaceProposalShape("Ducts",
            new SpaceProposalRun([1, 1, 5], [9, 1, 5], new SpaceProposalProfile(SpaceProposalProfileKind.Rect, WidthFt: 1, HeightFt: 1, Up: [1, 0, 0])))));
        Assert.That(new[] { duplicateId, doubleTarget, addWithSubject, tiltedUp }.Select(g => (g.Kind, g.Proposal)), Is.EqualTo(new[] {
            (SpaceReplayGapKind.UnsupportedQuestion, (string?)"p"), (SpaceReplayGapKind.UnsupportedQuestion, "two"),
            (SpaceReplayGapKind.UnsupportedQuestion, "bad-add"), (SpaceReplayGapKind.UnsupportedQuestion, "bad-rect")
        }));

        // Without evidence, a valid alternative still asks for the observed box; a non-rigid delta never resolves.
        var noEvidence = SpaceReplay.Execute(new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, null, question, Proposals: ProposalFixture.J8), new Dictionary<string, byte[]>());
        Assert.That((noEvidence.Gap!.Kind, noEvidence.Gap.NeededBox), Is.EqualTo((SpaceReplayGapKind.OutsideReach, (Aabb?)new Aabb(0, 0, 1, 40, 30, 11))));
        Assert.That(noEvidence.Provenance.ProposalsSha256, Is.EqualTo(ProposalFixture.J8.Sha256()));
    }

    [Test]
    public void ProposalsNeverCreateCoverage() {
        // A pipe added beyond the observed box certifies nothing there: the question still needs observed coverage.
        var addFar = new SpaceProposals([new SpaceProposalEdit("far-pipe", SpaceProposalEditKind.Add,
            Shape: ProposalFixture.RoundRun("Pipes", [70, 5, 5], [85, 5, 5], 0.5))]);
        var farSweep = ProposalFixture.Sweep(ProposalFixture.BoxRegion(65, 0, 0, 90, 10, 10), [[68, 7, 5], [88, 7, 5]], 1, 0.1);
        foreach (var proposals in new[] { null, addFar }) {
            var response = ProposalFixture.Ask(farSweep, proposals);
            Assert.That((response.Status, response.Gap!.Kind), Is.EqualTo((SpaceReplayStatus.Gap, SpaceReplayGapKind.OutsideReach)));
            Assert.That(response.Sweep, Is.Null, "never clear, never blocked: unobserved");
        }

        // Moving the fan out of observed space into unobserved space neither answers there nor leaves a phantom behind.
        var exile = new SpaceProposals([new SpaceProposalEdit("exile", SpaceProposalEditKind.Move,
            new SpaceProposalSubject(ProposalFixture.Host, "fan-1"), ProposalFixture.Translate(30, 0, 0))]);
        var there = new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([70, 15, 1, 80, 25, 10]));
        Assert.That(ProposalFixture.Ask(there, exile).Gap!.Kind, Is.EqualTo(SpaceReplayGapKind.OutsideReach));
        var home = new SpaceReplayQuestion(SpaceReplayQuestionKind.Corridor, Corridor: new CorridorQueryRequest([40, 15, 1, 55, 25, 10]));
        Assert.That(ProposalFixture.Ask(home, exile).Corridor!.Obstacles, Is.Empty);
    }

    [Test]
    public void StrictJsonEntranceAcceptsProposalsRefusesUnknownMembersAndEchoesTheCanonicalDigest() {
        var (snapshot, chunks) = ProposalFixture.J8World();
        var settings = SpaceReplayProtocol.CreateJsonSettings();
        var question = ProposalFixture.Sweep(ProposalFixture.BoxRegion(0, 8, 0, 30, 16, 10), [[2, 12, 5], [28, 12, 5]], 1, 0.1);
        var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question, Proposals: ProposalFixture.J8);
        var json = JsonConvert.SerializeObject(request, settings);

        var viaJson = SpaceReplay.ExecuteJson(json, chunks);
        Assert.That(viaJson.Status, Is.EqualTo(SpaceReplayStatus.Answered));
        Assert.That(ProposalFixture.Stable(viaJson), Is.EqualTo(ProposalFixture.Stable(SpaceReplay.Execute(request, chunks))));
        Assert.That(viaJson.Provenance.ProposalsSha256, Is.EqualTo(ProposalFixture.J8.Sha256()));

        foreach (var path in new[] { "proposals", "proposals.edits[0]", "proposals.edits[2].shape.run.profile", "proposals.edits[0].subject" }) {
            var tampered = JObject.Parse(json);
            ((JObject)tampered.SelectToken(path)!)["bogus"] = 1;
            var refused = SpaceReplay.ExecuteJson(tampered.ToString(Formatting.None), chunks);
            Assert.That((refused.Status, refused.Gap!.Kind), Is.EqualTo((SpaceReplayStatus.Gap, SpaceReplayGapKind.UnsupportedQuestion)), path);
        }
    }

    [Test]
    public void CanonicalFormMatchesAnIndependentRfc8785Implementation() {
        // Expected bytes and digest come from Node: keys sorted, nulls dropped, JSON.stringify numbers and strings (ECMAScript).
        var proposals = new SpaceProposals([
            new SpaceProposalEdit("move-fan", SpaceProposalEditKind.Move, new SpaceProposalSubject(new Placement("host-doc", null), "fan-1"),
                [6.123233995736766e-17, 1, 0, 0, -1, 6.123233995736766e-17, 0, 0, 0, 0, 1, 0, -30, -9.5, 0, 1]),
            new SpaceProposalEdit("box \"\u00e9\"\u0001", SpaceProposalEditKind.Add, Shape: new SpaceProposalShape("Generic Models",
                Box: new SpaceProposalBox([1e21, 1e-7, 123456789.125], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.1, 1e-6, 100]))),
            new SpaceProposalEdit("add-pipe", SpaceProposalEditKind.Add, Shape: new SpaceProposalShape("Pipes",
                new SpaceProposalRun([15, 5, 5], [15, 20, 5], new SpaceProposalProfile(SpaceProposalProfileKind.Rect, WidthFt: 1.5, HeightFt: 0.75, Up: [0, 0, 1]))))
        ]);
        const string Expected = "{\"edits\":[{\"delta\":[6.123233995736766e-17,1,0,0,-1,6.123233995736766e-17,0,0,0,0,1,0,-30,-9.5,0,1],"
            + "\"id\":\"move-fan\",\"kind\":\"move\",\"subject\":{\"placement\":{\"hostDocumentKey\":\"host-doc\"},\"uniqueId\":\"fan-1\"}},"
            + "{\"id\":\"box \\\"\u00e9\\\"\\u0001\",\"kind\":\"add\",\"shape\":{\"box\":{\"axisX\":[1,0,0],\"axisY\":[0,1,0],\"axisZ\":[0,0,1],"
            + "\"center\":[1e+21,1e-7,123456789.125],\"halfSize\":[0.1,0.000001,100]},\"category\":\"Generic Models\"}},"
            + "{\"id\":\"add-pipe\",\"kind\":\"add\",\"shape\":{\"category\":\"Pipes\",\"run\":{\"end\":[15,20,5],"
            + "\"profile\":{\"heightFt\":0.75,\"kind\":\"rect\",\"up\":[0,0,1],\"widthFt\":1.5},\"start\":[15,5,5]}}}]}";
        Assert.That(proposals.CanonicalJson(), Is.EqualTo(Expected));
        Assert.That(proposals.Sha256(), Is.EqualTo("a7b3794a00dc583f2bf062b152786d0808584dac3bcc1f904b73a5108167c06a"));
    }

    /// <summary>
    ///     Every double in Fixtures/jcs-numbers.txt canonicalizes exactly as ECMAScript JSON.stringify writes it: the review's
    ///     fuzz corpus, powers of two sampled across the range (2^-24 and 2^-44 diverged before), subnormals, +-0, integers
    ///     past 2^53 and the 1e21 / 1e-7 layout boundaries. Expected strings were generated once by Node:
    ///     <c>node dotnet/Pe.Shared.Portable.Tests/Fixtures/jcs-numbers.mjs &gt; dotnet/Pe.Shared.Portable.Tests/Fixtures/jcs-numbers.txt</c>.
    /// </summary>
    [Test]
    public void CanonicalNumbersMatchEcmaScriptAcrossTheCorpus() {
        var lines = File.ReadAllLines(Path.Combine(TestContext.CurrentContext.TestDirectory, "Fixtures", "jcs-numbers.txt"));
        Assert.That(lines, Has.Length.GreaterThan(600));
        var mismatches = new List<string>();
        foreach (var line in lines) {
            var space = line.IndexOf(' ');
            var value = BitConverter.Int64BitsToDouble(unchecked((long)Convert.ToUInt64(line.Substring(0, space), 16)));
            var expected = line.Substring(space + 1);
            var edit = new SpaceProposalEdit("n", SpaceProposalEditKind.Add, Shape: new SpaceProposalShape("Pipes",
                Box: new SpaceProposalBox([value, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1])));
            var canonical = new SpaceProposals([edit]).CanonicalJson();
            var start = canonical.IndexOf("\"center\":[", StringComparison.Ordinal) + 10;
            var actual = canonical.Substring(start, canonical.IndexOf(',', start) - start);
            if (actual != expected) mismatches.Add($"{line.Substring(0, space)}: node {expected} vs c# {actual}");
        }
        Assert.That(mismatches, Is.Empty, string.Join("\n", mismatches.Take(20)));
    }

    /// <summary>
    ///     Writes the J8 request (proposals-wire.json), its chunks and a PESR v1 frame (request.pesr) into
    ///     <c>PE_SPACE_PROPOSAL_EXAMPLE_DIR</c>, so the built <c>Pe.Space.Runner</c> can be driven with real bytes.
    /// </summary>
    [Test, Explicit("writes the J8 proposal wire example for the runner drive")]
    public void Write_j8_proposal_wire_example() {
        var dir = Environment.GetEnvironmentVariable("PE_SPACE_PROPOSAL_EXAMPLE_DIR");
        if (string.IsNullOrWhiteSpace(dir)) Assert.Ignore("PE_SPACE_PROPOSAL_EXAMPLE_DIR is unset");
        Directory.CreateDirectory(dir);
        var (snapshot, chunks) = ProposalFixture.J8World();
        File.WriteAllText(Path.Combine(dir, "proposals-sha256.txt"), ProposalFixture.J8.Sha256() + "\n" + ProposalFixture.J8.CanonicalJson() + "\n");
        Write("", ProposalFixture.Sweep(ProposalFixture.BoxRegion(0, 8, 0, 30, 16, 10), [[2, 12, 5], [28, 12, 5]], 1, 0.1));
        // The proposed pipe swept along its own path, blind to itself: the replay-only exclusion on the question.
        Write("-exclusion", ProposalFixture.Sweep(ProposalFixture.BoxRegion(10, 0, 0, 25, 25, 10), [[16, 3, 5], [16, 20, 5]], 0.5, 0)
            with { ProposalExclusions = ["add-pipe"] });

        void Write(string suffix, SpaceReplayQuestion question) {
            var request = new SpaceReplayRequest(SpaceReplayProtocol.SchemaVersion, snapshot, question, Proposals: ProposalFixture.J8);
            var json = JsonConvert.SerializeObject(request, Formatting.Indented, SpaceReplayProtocol.CreateJsonSettings());
            File.WriteAllText(Path.Combine(dir, $"proposals-wire{suffix}.json"), json);
            using var frame = new MemoryStream();
            var body = Encoding.UTF8.GetBytes(json);
            Span<byte> u32 = stackalloc byte[4];
            frame.Write(Encoding.ASCII.GetBytes(SpaceReplayProtocol.FrameMagic));
            BinaryPrimitives.WriteUInt32LittleEndian(u32, SpaceReplayProtocol.SchemaVersion); frame.Write(u32);
            BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)body.Length); frame.Write(u32);
            frame.Write(body);
            BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)chunks.Count); frame.Write(u32);
            foreach (var (sha, bytes) in chunks) {
                BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)sha.Length); frame.Write(u32);
                frame.Write(Encoding.ASCII.GetBytes(sha));
                BinaryPrimitives.WriteUInt32LittleEndian(u32, (uint)bytes.Length); frame.Write(u32);
                frame.Write(bytes);
            }
            File.WriteAllBytes(Path.Combine(dir, $"request{suffix}.pesr"), frame.ToArray());
        }
    }
}
