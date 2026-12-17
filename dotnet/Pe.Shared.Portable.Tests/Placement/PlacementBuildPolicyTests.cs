using Newtonsoft.Json;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Placement;
using Pe.Shared.RevitData.Rehearsal;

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

    [Test]
    public void ManualConvertSuccess_IsReplaceableUntilKeep_AndSatisfiesSettledDecision1() {
        var outcome = PlacementBuildRules.ConvertedOutcome(
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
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
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome), Is.Empty);

        // Violating Settled Decision #1 invariants must be flagged.
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { Kept = true }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { Replaceable = false }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { JointsVerified = false }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { ClearanceVerified = false }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { PlacedElementIds = Array.Empty<long>(), PlacedUniqueIds = Array.Empty<string>() }), Is.Not.Empty);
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
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome), Is.Empty);

        // Losing the draft or leaving residue violates Settled Decision #1.
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { DraftRetained = false }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { ResidueCount = 1 }), Is.Not.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(outcome with { PlacedElementIds = [999], PlacedUniqueIds = ["uid-999"] }), Is.Not.Empty);
    }

    [Test]
    public void KeepSuccess_AndKeepRefusalOnUnconvertedDraft_SatisfySettledDecision1() {
        var kept = PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Keep,
            PlacementBuildMode.Manual,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            CleanRecheck,
            placedElementIds: [201, 202],
            placedUniqueIds: ["uid-201", "uid-202"],
            jointsVerified: true,
            clearanceVerified: true,
            report: "KEEP: 2 recorded elements retagged PEA-TK-DONE.");

        Assert.That(kept.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(kept.Kept, Is.True);
        Assert.That(kept.Replaceable, Is.False);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(kept), Is.Empty);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(kept with { Replaceable = true }), Is.Not.Empty);

        var refusedKeep = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Keep,
            PlacementBuildMode.Manual,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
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
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(refusedKeep), Is.Empty);
    }

    [Test]
    public void AutomaticConvert_KeepsOnSuccess_AndRollsBackWithZeroResidueOnRefusal() {
        var success = PlacementBuildRules.KeptOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Automatic,
            DocKey,
            generation: Guid.NewGuid().ToString("D"),
            CleanRecheck,
            placedElementIds: [301, 302, 303],
            placedUniqueIds: ["uid-301", "uid-302", "uid-303"],
            jointsVerified: true,
            clearanceVerified: true,
            report: "COMMITTED.\nKEEP: 3 recorded elements retagged PEA-TK-DONE.");

        Assert.That(success.State, Is.EqualTo(PlacementBuildState.Kept));
        Assert.That(success.Kept, Is.True);
        Assert.That(success.Replaceable, Is.False);
        Assert.That(success.JointsVerified, Is.True);
        Assert.That(success.ClearanceVerified, Is.True);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(success), Is.Empty);

        // Automatic mode must never leave a Converted-but-unkept state.
        var badAuto = success with { State = PlacementBuildState.Converted, Kept = false, Replaceable = true };
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(badAuto), Is.Not.Empty);

        // Fresh automatic refusal leaves zero partial elements (DraftRetained = false, ResidueCount = 0).
        var freshRefusal = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert,
            PlacementBuildMode.Automatic,
            DocKey,
            generation: null,
            CleanRecheck,
            PlacementFailureKind.Collision,
            "COMMIT REFUSED (trunk BLOCKED): conversion rolled back.",
            blocker: "Pipe 77",
            draftRetained: false,
            residueCount: 0,
            report: "COMMIT REFUSED");
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(freshRefusal), Is.Empty);

        // Existing-draft automatic refusal retains the prior draft with zero residue.
        var existingDraftRefusal = freshRefusal with { DraftRetained = true };
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(existingDraftRefusal), Is.Empty);

        // Any residue violates Settled Decision #1.
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(freshRefusal with { ResidueCount = 2 }), Is.Not.Empty);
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
    public void CompareWithRehearsal_DetectsMatchAndEveryMismatchCategory() {
        var fence = new DocumentOpenFence("inc-1", "open-1", 0);
        var confirmedRoute = new RehearsalRoute(RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None);
        var confirmedRest = new RehearsalRestoration(
            Opened: true, RevisionBefore: 10, RevisionAfter: 14, Opaque: true,
            RollbackSucceeded: true, Confirmed: true,
            Residue: Array.Empty<RehearsalResidue>(),
            ChecksPerformed: ["rollback-status", "added-absent", "modified-element-geometry"]);
        var confirmedRehearsal = new RehearsalOutcome(
            Run: "run-001",
            RecipeSha256: "abc123",
            Alternative: new RehearsalAlternativeRef("alt-a", 2),
            DocumentKey: DocKey,
            OpeningFence: fence,
            Method: RehearsalMethod.InPlace,
            State: RehearsalState.Confirmed,
            Route: confirmedRoute,
            Restoration: confirmedRest,
            Systems: Array.Empty<DuctSystem>(),
            Region: null,
            CreatedUniqueIds: ["trial-1", "trial-2", "trial-3"],
            CreatedElementIds: [501, 502, 503],
            PlacementReport: "COMMIT 'winner'\nJOINTS: 2/2 placeholder elbows connected\nTAKEOFFS: 1/1\nVERDICT: clear.\nCOMMITTED.");

        var matchingBuild = PlacementBuildRules.ConvertedOutcome(
            DocKey,
            Guid.NewGuid().ToString("D"),
            CleanRecheck,
            placedElementIds: [601, 602, 603],
            placedUniqueIds: ["real-1", "real-2", "real-3"],
            report: "VERDICT: clear.\nCOMMITTED.");

        var match = PlacementBuildRules.CompareWithRehearsal(matchingBuild, confirmedRehearsal);
        Assert.That(match.RehearsalRunId, Is.EqualTo("run-001"));
        Assert.That(match.MatchesClearance, Is.True);
        Assert.That(match.MatchesJoints, Is.True);
        Assert.That(match.Differences, Is.Empty);

        // Late-blocker refusal diverges from confirmed rehearsal.
        var refusedBuild = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert, PlacementBuildMode.Manual, DocKey, null, CleanRecheck,
            PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED)", "Pipe 9", true, 0, "COMMIT REFUSED");
        var lateBlockerDiff = PlacementBuildRules.CompareWithRehearsal(refusedBuild, confirmedRehearsal);
        Assert.That(lateBlockerDiff.MatchesClearance, Is.False);
        Assert.That(lateBlockerDiff.MatchesJoints, Is.False);
        Assert.That(lateBlockerDiff.Differences, Has.Some.Contains("Refused"));

        // Unconfirmed rehearsal never validates a build.
        var incidentRehearsal = confirmedRehearsal with {
            State = RehearsalState.Incident,
            Restoration = confirmedRest with { Confirmed = false }
        };
        var unconfirmedDiff = PlacementBuildRules.CompareWithRehearsal(matchingBuild, incidentRehearsal);
        Assert.That(unconfirmedDiff.MatchesClearance, Is.False);
        Assert.That(unconfirmedDiff.MatchesJoints, Is.False);
        Assert.That(unconfirmedDiff.Differences, Has.Some.Contains("not confirmed"));

        // Wrong document diverges.
        var wrongDocDiff = PlacementBuildRules.CompareWithRehearsal(matchingBuild, confirmedRehearsal with { DocumentKey = "doc:other" });
        Assert.That(wrongDocDiff.MatchesClearance, Is.False);
        Assert.That(wrongDocDiff.MatchesJoints, Is.False);
        Assert.That(wrongDocDiff.Differences, Has.Some.Contains("Document key mismatch"));

        // Element count delta is disclosed while clearance and joints still match.
        var countDeltaBuild = matchingBuild with {
            PlacedElementIds = [601, 602],
            PlacedUniqueIds = ["real-1", "real-2"]
        };
        var countDelta = PlacementBuildRules.CompareWithRehearsal(countDeltaBuild, confirmedRehearsal);
        Assert.That(countDelta.MatchesClearance, Is.True);
        Assert.That(countDelta.MatchesJoints, Is.True);
        Assert.That(countDelta.Differences, Has.Some.Contains("element count differs"));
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
            PlacementBuildAction.Convert, PlacementBuildMode.Automatic, DocKey, generation: null, CleanRecheck,
            PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED)", "Pipe 1", draftRetained: false, residueCount: 0, "COMMIT REFUSED");
        Assert.That(noDraftRefusal.Generation, Is.Null);
        Assert.That(noDraftRefusal.DraftRetained, Is.False);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(noDraftRefusal), Is.Empty);

        var priorGen = Guid.NewGuid().ToString("D");
        var priorDraftRefusal = PlacementBuildRules.RefusedOutcome(
            PlacementBuildAction.Convert, PlacementBuildMode.Manual, DocKey, generation: priorGen, CleanRecheck,
            PlacementFailureKind.Collision, "COMMIT REFUSED (trunk BLOCKED)", "Pipe 1", draftRetained: true, residueCount: 0, "COMMIT REFUSED");
        Assert.That(priorDraftRefusal.Generation, Is.EqualTo(priorGen));
        Assert.That(priorDraftRefusal.DraftRetained, Is.True);
        Assert.That(PlacementBuildRules.ValidateSettledDecision1(priorDraftRefusal), Is.Empty);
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
