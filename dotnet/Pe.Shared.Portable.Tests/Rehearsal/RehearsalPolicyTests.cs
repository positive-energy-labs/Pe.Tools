using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using NUnit.Framework;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Rehearsal;
using Pe.Shared.RevitData.Space;

namespace Pe.Shared.Portable.Tests.Rehearsal;

[TestFixture]
public sealed class RehearsalPolicyTests {
    private static readonly JsonSerializerSettings WireJson = new() {
        NullValueHandling = NullValueHandling.Ignore,
        DateTimeZoneHandling = DateTimeZoneHandling.Utc,
        ContractResolver = new DefaultContractResolver {
            NamingStrategy = new CamelCaseNamingStrategy {
                ProcessDictionaryKeys = false,
                OverrideSpecifiedNames = false
            }
        },
        Converters = [new StringEnumConverter()]
    };

    [Test]
    public void Method_vocabulary_is_closed_and_Stage_A_is_unrepresentable() {
        var values = Enum.GetValues<RehearsalMethod>();
        var names = Enum.GetNames<RehearsalMethod>();
        Assert.Multiple(() => {
            Assert.That(values, Is.EqualTo(new[] { RehearsalMethod.InPlace, RehearsalMethod.DetachedWorker }));
            Assert.That(names, Has.None.Contains("StageA"));
            Assert.That(names, Has.None.Contains("SubTransaction"));
            Assert.That(names, Has.None.Contains("Regenerate"));
            Assert.That(JsonConvert.SerializeObject(RehearsalMethod.InPlace, WireJson), Is.EqualTo("\"in-place\""));
            Assert.That(JsonConvert.SerializeObject(RehearsalMethod.DetachedWorker, WireJson), Is.EqualTo("\"detached-worker\""));
        });
    }

    [TestCase(RehearsalWorksharingKind.None, false, 1, false, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    [TestCase(RehearsalWorksharingKind.None, true, 1, false, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    // J1 arm 2: purely additive ducts (incl. connected to an unowned terminal) borrowed 0 on file central.
    [TestCase(RehearsalWorksharingKind.FileCentral, false, 1, false, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    // J1 arm 2: existing-element edit on file central permanently borrowed 4 elements even after rollback.
    [TestCase(RehearsalWorksharingKind.FileCentral, true, 1, false, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.WorksharedExistingElementEdit)]
    [TestCase(RehearsalWorksharingKind.FileCentral, true, 1, false, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.WorksharedExistingElementEdit)]
    // J1 arm 2: cloud worksharing is unproven — never run in place even for purely additive recipes.
    [TestCase(RehearsalWorksharingKind.Cloud, false, 1, false, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.CloudWorksharingUnproven)]
    [TestCase(RehearsalWorksharingKind.Cloud, false, 1, false, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.CloudWorksharingUnproven)]
    [TestCase(RehearsalWorksharingKind.Cloud, true, 1, false, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.CloudWorksharingUnproven)]
    [TestCase(RehearsalWorksharingKind.Cloud, true, 1, false, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.CloudWorksharingUnproven)]
    // J1 arms 4/5: multi-option exploration invalidates Space caches every rollback -> DetachedWorker.
    [TestCase(RehearsalWorksharingKind.None, false, 3, false, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.MultiOptionExploration)]
    [TestCase(RehearsalWorksharingKind.None, false, 3, false, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.MultiOptionExploration)]
    // MAP risk tier + ADR 0075 + J1 arm 5: arbitrary scripts are never isolated by in-place rollback.
    [TestCase(RehearsalWorksharingKind.None, false, 1, true, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.ArbitraryScriptIsolation)]
    [TestCase(RehearsalWorksharingKind.None, false, 1, true, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.ArbitraryScriptIsolation)]
    // Read-only / open transaction / invalid option count.
    [TestCase(RehearsalWorksharingKind.None, false, 1, false, true, true, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.ReadOnlyDocument)]
    [TestCase(RehearsalWorksharingKind.None, false, 1, false, false, true, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.ReadOnlyDocument)]
    [TestCase(RehearsalWorksharingKind.None, false, 1, false, true, false, true,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.DocumentModifiable)]
    [TestCase(RehearsalWorksharingKind.None, false, 0, false, true, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.InvalidOptionCount)]
    [TestCase(RehearsalWorksharingKind.None, false, -2, false, true, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.InvalidOptionCount)]
    public void Legality_gate_enforces_J1_and_ADR_0075_matrix(
        RehearsalWorksharingKind worksharing,
        bool mutatesExisting,
        int optionCount,
        bool runsScript,
        bool workerAvailable,
        bool isReadOnly,
        bool isModifiable,
        RehearsalRouteKind expectedKind,
        RehearsalMethod? expectedMethod,
        RehearsalRouteReason expectedReason
    ) {
        var facts = new RehearsalFacts(worksharing, mutatesExisting, optionCount, runsScript, workerAvailable, isReadOnly, isModifiable);
        var route = RehearsalLegalityGate.Decide(facts);
        Assert.Multiple(() => {
            Assert.That(route.Kind, Is.EqualTo(expectedKind));
            Assert.That(route.Method, Is.EqualTo(expectedMethod));
            Assert.That(route.Reason, Is.EqualTo(expectedReason));
            if (expectedKind == RehearsalRouteKind.InPlace)
                Assert.That(route.Detail, Is.Null);
            else
                Assert.That(route.Detail, Is.Not.Null.And.Not.Empty);
        });
    }

    [Test]
    public void FactsForRecipe_classifies_typed_recipes_and_always_routes_scripts_away_from_in_place() {
        var heal = new RehearsalRunRequest(RehearsalRecipeKind.DuctHeal, DuctHeal: new DuctHealRequest([]));
        var fan = new RehearsalRunRequest(RehearsalRecipeKind.DuctAssignFan, DuctAssignFan: new DuctAssignFanRequest(1, 2));
        var placement = new RehearsalRunRequest(RehearsalRecipeKind.PlacementCommit, Placement: new PlacementRehearsalRecipe("Level 1"));
        var script = new RehearsalRunRequest(RehearsalRecipeKind.Script, WorkerAvailable: true);

        var healRouteWs = RehearsalLegalityGate.Decide(RehearsalLegalityGate.FactsForRecipe(heal, RehearsalWorksharingKind.FileCentral, false));
        var fanRouteWs = RehearsalLegalityGate.Decide(RehearsalLegalityGate.FactsForRecipe(fan, RehearsalWorksharingKind.FileCentral, false));
        var placementRouteWs = RehearsalLegalityGate.Decide(RehearsalLegalityGate.FactsForRecipe(placement, RehearsalWorksharingKind.FileCentral, false));
        var scriptRouteNonWs = RehearsalLegalityGate.Decide(RehearsalLegalityGate.FactsForRecipe(script, RehearsalWorksharingKind.None, false));

        Assert.Multiple(() => {
            Assert.That(healRouteWs.Kind, Is.EqualTo(RehearsalRouteKind.Refused));
            Assert.That(healRouteWs.Reason, Is.EqualTo(RehearsalRouteReason.WorksharedExistingElementEdit));
            Assert.That(fanRouteWs.Kind, Is.EqualTo(RehearsalRouteKind.Refused));
            Assert.That(fanRouteWs.Reason, Is.EqualTo(RehearsalRouteReason.WorksharedExistingElementEdit));
            Assert.That(placementRouteWs.Kind, Is.EqualTo(RehearsalRouteKind.Refused));
            Assert.That(placementRouteWs.Reason, Is.EqualTo(RehearsalRouteReason.WorksharedExistingElementEdit));
            Assert.That(scriptRouteNonWs.Kind, Is.EqualTo(RehearsalRouteKind.DetachedWorker));
            Assert.That(scriptRouteNonWs.Reason, Is.EqualTo(RehearsalRouteReason.ArbitraryScriptIsolation));
        });
    }

    [Test]
    public void Restoration_evaluator_marks_clean_opaque_rollback_confirmed_and_cancelled_with_proof() {
        // J1 arms 3 & 4: rolled-back TransactionGroup advances Revision (+4) with opaque=true while restoring cleanly.
        var (confirmedState, confirmedRest, _) = RehearsalRestorationEvaluator.Evaluate(
            revisionBefore: 10, revisionAfter: 14, opaque: true,
            rollbackSucceeded: true, isModifiableAfter: false, residue: [], wasCancelled: false);

        var (cancelledState, cancelledRest, cancelReason) = RehearsalRestorationEvaluator.Evaluate(
            revisionBefore: 10, revisionAfter: 13, opaque: true,
            rollbackSucceeded: true, isModifiableAfter: false, residue: [], wasCancelled: true);

        Assert.Multiple(() => {
            Assert.That(confirmedState, Is.EqualTo(RehearsalState.Confirmed));
            Assert.That(confirmedRest.Confirmed, Is.True);
            Assert.That(confirmedRest.Opaque, Is.True);
            Assert.That(confirmedRest.RevisionBefore, Is.EqualTo(10));
            Assert.That(confirmedRest.RevisionAfter, Is.EqualTo(14));
            Assert.That(confirmedRest.Residue, Is.Empty);

            Assert.That(cancelledState, Is.EqualTo(RehearsalState.Cancelled));
            Assert.That(cancelledRest.Confirmed, Is.True);
            Assert.That(cancelledRest.RollbackSucceeded, Is.True);
            Assert.That(cancelledRest.Residue, Is.Empty);
            Assert.That(cancelReason, Does.Contain("cancelled"));
        });
    }

    [Test]
    public void Restoration_evaluator_makes_every_uncertain_restoration_an_incident() {
        var residue = new[] { new RehearsalResidue(42, "uid-42", "still-present", "leftover element") };

        var (s1, r1, _) = RehearsalRestorationEvaluator.Evaluate(10, 14, true, rollbackSucceeded: false, isModifiableAfter: false, residue: [], wasCancelled: false);
        var (s2, r2, _) = RehearsalRestorationEvaluator.Evaluate(10, 14, true, rollbackSucceeded: false, isModifiableAfter: false, residue: [], wasCancelled: true);
        var (s3, r3, _) = RehearsalRestorationEvaluator.Evaluate(10, 14, true, rollbackSucceeded: true, isModifiableAfter: false, residue: residue, wasCancelled: false);
        var (s4, r4, _) = RehearsalRestorationEvaluator.Evaluate(10, 14, true, rollbackSucceeded: true, isModifiableAfter: true, residue: [], wasCancelled: false);
        var (s5, r5, _) = RehearsalRestorationEvaluator.Evaluate(10, 9, true, rollbackSucceeded: true, isModifiableAfter: false, residue: [], wasCancelled: false);
        var (s6, r6, _) = RehearsalRestorationEvaluator.Evaluate(10, 14, true, rollbackSucceeded: true, isModifiableAfter: false, residue: [], wasCancelled: false, restorationVerified: false);

        Assert.Multiple(() => {
            foreach (var (state, rest) in new[] { (s1, r1), (s2, r2), (s3, r3), (s4, r4), (s5, r5), (s6, r6) }) {
                Assert.That(state, Is.EqualTo(RehearsalState.Incident));
                Assert.That(rest.Confirmed, Is.False);
                Assert.That(rest.Residue, Is.Not.Empty);
                Assert.That(rest.Reason, Is.Not.Null.And.Not.Empty);
            }
        });
    }

    [Test]
    public void Recipe_sha_and_epoch_record_capture_identity_and_preserve_conservative_invalidation() {
        var req1 = new RehearsalRunRequest(
            RehearsalRecipeKind.DuctAssignFan,
            Run: "11111111-1111-1111-1111-111111111111",
            DuctAssignFan: new DuctAssignFanRequest(100, 200));
        var req2 = req1 with { Run = "22222222-2222-2222-2222-222222222222", RecipeSha256 = "ignored-for-hash" };
        var edited = req1 with { DuctAssignFan = new DuctAssignFanRequest(100, 201) };

        var sha1 = RehearsalIdentityRules.ComputeRecipeSha256(req1);
        var sha2 = RehearsalIdentityRules.ComputeRecipeSha256(req2);
        var shaEdited = RehearsalIdentityRules.ComputeRecipeSha256(edited);

        var fence = new DocumentOpenFence("inc-1", "open-1", 1);
        var identity = new RehearsalRunIdentity(
            req1.Run!, sha1, new RehearsalAlternativeRef("alt-a", 2), "doc:model", fence, RevisionBefore: 10);
        var epoch = RehearsalIdentityRules.CreateEpoch(identity, revisionAfter: 14, opaque: true, new DateTime(2026, 12, 17, 12, 0, 0, DateTimeKind.Utc));

        Assert.Multiple(() => {
            Assert.That(sha1, Has.Length.EqualTo(64));
            Assert.That(sha2, Is.EqualTo(sha1));
            Assert.That(shaEdited, Is.Not.EqualTo(sha1));
            Assert.That(epoch.Run, Is.EqualTo(identity.Run));
            Assert.That(epoch.RevisionBefore, Is.EqualTo(10));
            Assert.That(epoch.RevisionAfter, Is.EqualTo(14));
            Assert.That(epoch.Opaque, Is.True);
            Assert.That(epoch.ConservativeCacheInvalidationPreserved, Is.True);
        });
    }

    [Test]
    public void RehearsalOutcome_wire_json_roundtrips_with_expected_seam_contract_fields() {
        var fence = new DocumentOpenFence("inc-1", "open-1", 1);
        var outcome = new RehearsalOutcome(
            Run: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            RecipeSha256: new string('a', 64),
            Alternative: new RehearsalAlternativeRef("alt-1", 3),
            DocumentKey: "path:C:/models/sample.rvt",
            OpeningFence: fence,
            Method: RehearsalMethod.InPlace,
            State: RehearsalState.Confirmed,
            Route: new RehearsalRoute(RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None),
            Restoration: new RehearsalRestoration(10, 14, Opaque: true, RollbackSucceeded: true, Confirmed: true, Residue: []),
            Systems: [new DuctSystem(101, "EX 1", "ExhaustAir", true, 50, 0, 0.12839, [1, 2], [new DuctSection(1, 444.0, 0.05, [10, 11])])],
            Region: new SpaceStagingReceipt("tok-1", new SpaceStagedFile(new string('b', 64), 1024), [new SpaceStagedFile(new string('c', 64), 2048)], null),
            CreatedUniqueIds: ["uid-new-fitting-1"],
            Epoch: new RehearsalEpoch("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "path:C:/models/sample.rvt", fence, 10, 14, true,
                new DateTime(2026, 12, 17, 17, 0, 0, DateTimeKind.Utc)));

        var json = JsonConvert.SerializeObject(outcome, WireJson);
        var obj = JObject.Parse(json);
        var decoded = JsonConvert.DeserializeObject<RehearsalOutcome>(json, WireJson);

        Assert.Multiple(() => {
            Assert.That(obj["run"]?.Value<string>(), Is.EqualTo(outcome.Run));
            Assert.That(obj["recipeSha256"]?.Value<string>(), Is.EqualTo(outcome.RecipeSha256));
            Assert.That(obj["alternative"]?["id"]?.Value<string>(), Is.EqualTo("alt-1"));
            Assert.That(obj["alternative"]?["revision"]?.Value<int>(), Is.EqualTo(3));
            Assert.That(obj["method"]?.Value<string>(), Is.EqualTo("in-place"));
            Assert.That(obj["state"]?.Value<string>(), Is.EqualTo("confirmed"));
            Assert.That(obj["restoration"]?["revisionBefore"]?.Value<long>(), Is.EqualTo(10));
            Assert.That(obj["restoration"]?["revisionAfter"]?.Value<long>(), Is.EqualTo(14));
            Assert.That(obj["restoration"]?["opaque"]?.Value<bool>(), Is.True);
            Assert.That(obj["restoration"]?["residue"]?.Count(), Is.Zero);
            Assert.That(obj["systems"]?.Count(), Is.EqualTo(1));
            Assert.That(obj["region"]?["token"]?.Value<string>(), Is.EqualTo("tok-1"));
            Assert.That(obj["createdUniqueIds"]?[0]?.Value<string>(), Is.EqualTo("uid-new-fitting-1"));
            Assert.That(decoded, Is.Not.Null);
            Assert.That(decoded!.State, Is.EqualTo(RehearsalState.Confirmed));
            Assert.That(decoded.Method, Is.EqualTo(RehearsalMethod.InPlace));
            Assert.That(decoded.Systems, Has.Count.EqualTo(1));
            Assert.That(decoded.CreatedUniqueIds, Is.EqualTo(new[] { "uid-new-fitting-1" }));
        });
    }
}
