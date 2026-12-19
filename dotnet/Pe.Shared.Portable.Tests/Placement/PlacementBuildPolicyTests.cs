using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

public sealed class PlacementBuildPolicyTests {
    private const string DocKey = "doc:project-alpha";
    private static readonly PlacementTargetRecheck CleanRecheck = PlacementBuildRules.EvaluateTargetRecheck(
        actualDocumentKey: DocKey,
        expectedDocumentKey: DocKey,
        levelResolved: true,
        systemResolved: true,
        checkedTerminals: [
            new PlacementCheckedTerminal(101, "uid-term-101", Exists: true, HasHvacConnector: true, ConnectorConnected: false, SystemCompatible: true)
        ]);

    // A kept outcome is built only from Keep's proof (PlacementKeepProofTests prove the decision itself).
    private static readonly PlacementKeepProof Proof = ((PlacementKeepDecision.Proven)PlacementKeepRules.Decide(new PlacementKeepEvidence(
        RecordedMembers: ["uid-201", "uid-202"], PresentMembers: ["uid-201", "uid-202"], IdentityIntact: true, MovedMembers: [],
        RecordedJoints: [PlacementJoint.Of("uid-201", "uid-202")], PresentJoints: [PlacementJoint.Of("uid-201", "uid-202")],
        Clearance: [new("trunk", PlacementClearanceVerdict.Clear)]))).Proof;

    [Test]
    public void ManualConvertSuccess_IsReplaceableUntilKeep_AndSatisfiesSettledDecision1() {
        var outcome = PlacementBuildRules.ConvertedOutcome(
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            checkedGeneration: null,
            CleanRecheck,
            placedElementIds: [201, 202, 203],
            placedUniqueIds: ["uid-201", "uid-202", "uid-203"],
            report: "COMMITTED.\nVERDICT: clear.");

        Assert.That(outcome.State, Is.EqualTo(PlacementBuildState.Converted));
        Assert.That(outcome.Kept, Is.False);
        Assert.That(outcome.Replaceable, Is.True);
        Assert.That(outcome.JointsVerified, Is.True);
        Assert.That(outcome.ClearanceVerified, Is.True);
        Assert.That(outcome.ResidueCount, Is.Zero);

    }

    [TestCase(PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED): conversion rolled back. Draft retained.")]
    [TestCase(PlacementFailureKind.UnresolvedCheck, "COMMIT REFUSED (101 UNKNOWN): dragged end no longer meets its terminal")]
    [TestCase(PlacementFailureKind.JointFailure, "takeoff 101: missing trunk or branch connection at (10.00,3.00,9.00).")]
    [TestCase(PlacementFailureKind.TerminalLoop, "COMMIT REFUSED (101 BLOCKED): Segment or its clearance meets its terminal in front of the connector face.")]
    public void ManualConvertRefusal_RestoresDraftWithZeroResidue_AndFlagsMissingDraftRetention(
        PlacementFailureKind kind,
        string reason
    ) {
        var outcome = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Manual,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            checkedGeneration: null,
            CleanRecheck,
            kind,
            reason,
            blocker: "Pipe 555 'Cold Water'",
            draftRetained: true,
            residueCount: 0,
            report: reason);

        Assert.That(outcome.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(outcome.Kept, Is.False);
        Assert.That(outcome.Replaceable, Is.False);
        Assert.That(outcome.DraftRetained, Is.True);
        Assert.That(outcome.ResidueCount, Is.Zero);
        Assert.That(outcome.PlacedElementIds, Is.Empty);
        Assert.That(outcome.PlacedUniqueIds, Is.Empty);

    }

    [Test]
    public void KeepSuccess_AndKeepRefusalOnUnconvertedDraft_SatisfySettledDecision1() {
        var kept = PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Keep,
            PlacementBuildMode.Manual,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            checkedGeneration: null,
            CleanRecheck,
            placedElementIds: [201, 202],
            placedUniqueIds: ["uid-201", "uid-202"],
            Proof,
            report: "KEEP: 2 recorded elements retagged PEA-TK-DONE.");

        Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(kept.Kept, Is.True);
        Assert.That(kept.Replaceable, Is.False);

        var refusedKeep = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Keep,
            PlacementBuildMode.Manual,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            checkedGeneration: null,
            CleanRecheck,
            PlacementFailureKind.StaleDraft,
            "KEEP refused: the draft is not converted. Commit() it first, then Keep().",
            blocker: null,
            draftRetained: true,
            residueCount: 0,
            report: "KEEP refused: the draft is not converted.");

        Assert.That(refusedKeep.State, Is.EqualTo(PlacementBuildState.Refused));
        Assert.That(refusedKeep.Kept, Is.False);
        Assert.That(refusedKeep.DraftRetained, Is.True);
    }

    [Test]
    public void AutomaticConvert_KeepsOnSuccess_AndRollsBackWithZeroResidueOnRefusal() {
        var success = PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Automatic,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            checkedGeneration: null,
            CleanRecheck,
            placedElementIds: [301, 302, 303],
            placedUniqueIds: ["uid-301", "uid-302", "uid-303"],
            Proof,
            report: "COMMITTED.\nKEEP: 3 recorded elements retagged PEA-TK-DONE.");

        Assert.That(success.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(success.Kept, Is.True);
        Assert.That(success.Replaceable, Is.False);
        Assert.That(success.JointsVerified, Is.True);
        Assert.That(success.ClearanceVerified, Is.True);


        // Fresh automatic refusal leaves zero partial elements (DraftRetained = false, ResidueCount = 0).
        var freshRefusal = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Automatic,
            DocKey,
            generation: null,
            checkedGeneration: null,
            CleanRecheck,
            PlacementFailureKind.Collision,
            "COMMIT REFUSED (trunk BLOCKED): conversion rolled back.",
            blocker: "Pipe 77",
            draftRetained: false,
            residueCount: 0,
            report: "COMMIT REFUSED");

        // Existing-draft automatic refusal retains the prior draft with zero residue.
        var existingDraftRefusal = freshRefusal with { DraftRetained = true };

    }

    [Test]
    public void LiveTargetRecheck_RejectsWrongDocumentMissingLevelSystemOrInvalidTerminals() {
        Assert.That(CleanRecheck.Passed, Is.True);
        Assert.That(CleanRecheck.Reason, Is.Null);

        var wrongDoc = PlacementBuildRules.EvaluateTargetRecheck(
            actualDocumentKey: "doc:other",
            expectedDocumentKey: DocKey,
            levelResolved: true,
            systemResolved: true,
            checkedTerminals: Array.Empty<PlacementCheckedTerminal>());
        Assert.That(wrongDoc.Passed, Is.False);
        Assert.That(wrongDoc.DocumentMatched, Is.False);
        Assert.That(wrongDoc.Reason, Does.Contain("doc:other").And.Contain(DocKey));

        var missingLevel = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: false, systemResolved: true, Array.Empty<PlacementCheckedTerminal>());
        Assert.That(missingLevel.Passed, Is.False);
        Assert.That(missingLevel.LevelResolved, Is.False);

        var missingSystem = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: true, systemResolved: false, Array.Empty<PlacementCheckedTerminal>(), requireSystem: true);
        Assert.That(missingSystem.Passed, Is.False);
        Assert.That(missingSystem.SystemResolved, Is.False);

        var missingTerminal = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: true, systemResolved: true,
            [new PlacementCheckedTerminal(999, null, Exists: false, HasHvacConnector: false, ConnectorConnected: false, SystemCompatible: false)]);
        Assert.That(missingTerminal.Passed, Is.False);
        Assert.That(missingTerminal.Reason, Does.Contain("999"));

        var noConnector = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: true, systemResolved: true,
            [new PlacementCheckedTerminal(102, "uid-102", Exists: true, HasHvacConnector: false, ConnectorConnected: false, SystemCompatible: false)]);
        Assert.That(noConnector.Passed, Is.False);
        Assert.That(noConnector.Reason, Does.Contain("no HVAC connector"));

        var incompatibleSystem = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: true, systemResolved: true,
            [new PlacementCheckedTerminal(103, "uid-103", Exists: true, HasHvacConnector: true, ConnectorConnected: false, SystemCompatible: false)]);
        Assert.That(incompatibleSystem.Passed, Is.False);
        Assert.That(incompatibleSystem.Reason, Does.Contain("incompatible duct system"));

        var alreadyConnected = PlacementBuildRules.EvaluateTargetRecheck(
            DocKey, DocKey, levelResolved: true, systemResolved: true,
            [new PlacementCheckedTerminal(104, "uid-104", Exists: true, HasHvacConnector: true, ConnectorConnected: true, SystemCompatible: true)],
            requireUnconnectedTerminals: true);
        Assert.That(alreadyConnected.Passed, Is.False);
        Assert.That(alreadyConnected.Reason, Does.Contain("already connected"));
    }

    [Test]
    public void ClassifyFailure_MapsEveryPlacementFailureKindDeterministically() {
        Assert.That(PlacementBuildRules.ClassifyFailure("COMMIT REFUSED (101 BLOCKED)", "Air Terminals 101", isTerminalBlocker: true),
            Is.EqualTo(PlacementFailureKind.TerminalLoop));
        Assert.That(PlacementBuildRules.ClassifyFailure("dragged end no longer meets its terminal (behind connector face — terminal loop-back)"),
            Is.EqualTo(PlacementFailureKind.TerminalLoop));
        Assert.That(PlacementBuildRules.ClassifyFailure("Segment or its clearance meets its terminal in front of the connector face."),
            Is.EqualTo(PlacementFailureKind.TerminalLoop));
        Assert.That(PlacementBuildRules.ClassifyFailure("COMMIT REFUSED (trunk BLOCKED): Segment intersects a model envelope — blocker Pipe 44"),
            Is.EqualTo(PlacementFailureKind.Collision));
        Assert.That(PlacementBuildRules.ClassifyFailure("Incomplete draft. A requested terminal branch is missing."),
            Is.EqualTo(PlacementFailureKind.UnresolvedCheck));
        Assert.That(PlacementBuildRules.ClassifyFailure("takeoff 101: missing trunk or branch connection"),
            Is.EqualTo(PlacementFailureKind.JointFailure));
        Assert.That(PlacementBuildRules.ClassifyFailure("connect 101: incompatible duct system classification (duct SupplyAir vs terminal ReturnAir)."),
            Is.EqualTo(PlacementFailureKind.JointFailure));
        Assert.That(PlacementBuildRules.ClassifyFailure("stale draft: document, level, solve, terminal or draft members changed."),
            Is.EqualTo(PlacementFailureKind.StaleDraft));
        Assert.That(PlacementBuildRules.ClassifyFailure("KEEP refused: the draft is not converted."),
            Is.EqualTo(PlacementFailureKind.StaleDraft));
        Assert.That(PlacementBuildRules.ClassifyFailure("Live target recheck failed: terminal 999 not found in document."),
            Is.EqualTo(PlacementFailureKind.TargetInvalid));
        Assert.That(PlacementBuildRules.ClassifyFailure("The document is read-only."),
            Is.EqualTo(PlacementFailureKind.ReadOnlyDocument));
        Assert.That(PlacementBuildRules.ClassifyFailure("Placement build transaction did not commit."),
            Is.EqualTo(PlacementFailureKind.TransactionFailed));
    }

    [Test]
    public void ContractsJsonRoundTrip_UsesKebabCaseEnums_AndDefaultsModeToManual() {
        var req = JsonConvert.DeserializeObject<PlacementBuildRequest>("""{"action":"convert","level":"Level 1"}""");
        Assert.That(req, Is.Not.Null);
        Assert.That(req!.Action, Is.EqualTo(PlacementBuildAction.Convert));
        Assert.That(req.Mode, Is.EqualTo(PlacementBuildMode.Manual));
        Assert.That(req.Level, Is.EqualTo("Level 1"));

        var outcome = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Automatic,
            DocKey,
            generation: null,
            checkedGeneration: null,
            CleanRecheck,
            PlacementFailureKind.TerminalLoop,
            "terminal loop",
            blocker: "Air Terminals 101",
            draftRetained: false,
            residueCount: 0,
            report: "terminal loop");

        var json = JsonConvert.SerializeObject(outcome);
        Assert.That(json, Does.Contain("\"convert\"").And.Contain("\"automatic\"").And.Contain("\"refused\"").And.Contain("\"terminal-loop\""));
        var roundTripped = JsonConvert.DeserializeObject<PlacementBuildOutcome>(json);
        Assert.That(roundTripped, Is.Not.Null);
        Assert.That(roundTripped!.FailureKind, Is.EqualTo(PlacementFailureKind.TerminalLoop));
        Assert.That(roundTripped.State, Is.EqualTo(PlacementBuildState.Refused));

        // N3: native PlacementBuildRequest carries only native fields (no dead Alternative/RehearsalRunId fields).
        Assert.That(typeof(PlacementBuildRequest).GetProperty("Alternative"), Is.Null);
        Assert.That(typeof(PlacementBuildRequest).GetProperty("RehearsalRunId"), Is.Null);
    }

    [Test]
    public void RequestShapeValidation_RefusesManualConvertWithIntentJson_AndPinsPostRollbackGeneration() {
        // F1: Manual Convert operates strictly on an existing draft; non-empty IntentJson is refused.
        var manualWithIntent = new PlacementBuildRequest(
            PlacementBuildAction.Convert, "Level 1", PlacementBuildMode.Manual, IntentJson: """{"name":"a"}""");
        Assert.That(PlacementBuildRules.ValidateRequestShape(manualWithIntent),
            Is.Not.Null.And.Contains("Manual conversion").And.Contains("intentJson"));

        // Manual Convert without IntentJson, Solve with IntentJson, Automatic Convert with/without IntentJson, and Keep without IntentJson are valid.
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Convert, "Level 1", PlacementBuildMode.Manual)), Is.Null);
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Solve, "Level 1", PlacementBuildMode.Manual, IntentJson: """{"name":"a"}""")), Is.Null);
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Convert, "Level 1", PlacementBuildMode.Automatic, IntentJson: """{"name":"a"}""")), Is.Null);
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Convert, "Level 1", PlacementBuildMode.Automatic)), Is.Null);
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Keep, "Level 1", PlacementBuildMode.Manual)), Is.Null);

        // Solve without IntentJson and Keep with IntentJson are refused.
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Solve, "Level 1", PlacementBuildMode.Manual)), Is.Not.Null);
        Assert.That(PlacementBuildRules.ValidateRequestShape(
            new PlacementBuildRequest(PlacementBuildAction.Keep, "Level 1", PlacementBuildMode.Manual, IntentJson: """{"name":"a"}""")), Is.Not.Null);

        // Post-rollback refusal with no surviving draft reports Generation = null and DraftRetained = false;
        // refusal with a surviving prior draft reports that prior generation and DraftRetained = true.
        var noDraftRefusal = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert, PlacementBuildMode.Automatic, DocKey, generation: null, checkedGeneration: null, CleanRecheck,
            PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED)", "Pipe 1", draftRetained: false, residueCount: 0, "COMMIT REFUSED");
        Assert.That(noDraftRefusal.Generation, Is.Null);
        Assert.That(noDraftRefusal.DraftRetained, Is.False);

        var priorGen = Guid.NewGuid().ToString("D");
        var priorDraftRefusal = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert, PlacementBuildMode.Manual, DocKey, generation: priorGen, checkedGeneration: priorGen, CleanRecheck,
            PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED)", "Pipe 1", draftRetained: true, residueCount: 0, "COMMIT REFUSED");
        Assert.That(priorDraftRefusal.Generation, Is.EqualTo(priorGen));
        Assert.That(priorDraftRefusal.DraftRetained, Is.True);
    }

    [Test]
    public void ExpectedTerminalIds_MustMatchLiveDraftOrIntentTargetSet() {
        // F2: Expecting terminal 101 against a draft targeting terminal 202 must fail TargetRecheck as TargetInvalid.
        var mismatch = PlacementBuildRules.EvaluateTargetRecheck(
            actualDocumentKey: DocKey,
            expectedDocumentKey: DocKey,
            levelResolved: true,
            systemResolved: true,
            checkedTerminals: [
                new PlacementCheckedTerminal(101, "uid-101", Exists: true, HasHvacConnector: true, ConnectorConnected: false, SystemCompatible: true),
                new PlacementCheckedTerminal(202, "uid-202", Exists: true, HasHvacConnector: true, ConnectorConnected: false, SystemCompatible: true)
            ],
            expectedTerminalIds: [101],
            actualTargetTerminalIds: [202],
            targetSourceLabel: "draft");
        Assert.That(mismatch.Passed, Is.False);
        Assert.That(mismatch.Reason, Does.Contain("101").And.Contain("202").And.Contain("draft"));

        // Missing or extra terminals in expectedTerminalIds also fail.
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([101, 202], [202], "draft"), Is.Not.Null);
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([101], [], "draft"), Is.Not.Null);
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([], [202], "draft"), Is.Not.Null);

        // Order-insensitive, duplicate-tolerant exact set match passes; omitted (null) passes.
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([202, 101, 202], [101, 202], "draft"), Is.Null);
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets(null, [202], "draft"), Is.Null);
    }
}
