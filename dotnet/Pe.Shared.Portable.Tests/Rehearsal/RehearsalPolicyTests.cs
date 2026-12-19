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

    // Exercises the exact single FactsForRecipe -> Decide path used by production (RehearsalRunner).
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 1, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    [TestCase(RehearsalRecipeKind.DuctAssignFan, RehearsalWorksharingKind.None, 1, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    [TestCase(RehearsalRecipeKind.PlacementCommit, RehearsalWorksharingKind.None, 1, false, false, false,
        RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None)]
    // Any workshared file-central document routes away from in-place (no caller-asserted additive bypass exists).
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.FileCentral, 1, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.WorksharedFileCentral)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.FileCentral, 1, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.WorksharedFileCentral)]
    [TestCase(RehearsalRecipeKind.PlacementCommit, RehearsalWorksharingKind.FileCentral, 1, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.WorksharedFileCentral)]
    // Cloud worksharing is unproven and never runs in place.
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.Cloud, 1, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.CloudWorksharingUnproven)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.Cloud, 1, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.CloudWorksharingUnproven)]
    // Multi-option exploration invalidates Space caches every rollback -> DetachedWorker.
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 3, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.MultiOptionExploration)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 3, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.MultiOptionExploration)]
    // Arbitrary scripts are never isolated by in-place rollback (MAP risk tier / ADR 0075 / J1 arm 5).
    [TestCase(RehearsalRecipeKind.Script, RehearsalWorksharingKind.None, 1, true, false, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.ArbitraryScriptIsolation)]
    [TestCase(RehearsalRecipeKind.Script, RehearsalWorksharingKind.None, 1, false, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.ArbitraryScriptIsolation)]
    // Read-only / open transaction / invalid option count.
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 1, true, true, false,
        RehearsalRouteKind.DetachedWorker, RehearsalMethod.DetachedWorker, RehearsalRouteReason.ReadOnlyDocument)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 1, false, true, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.ReadOnlyDocument)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 1, true, false, true,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.DocumentModifiable)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, 0, true, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.InvalidOptionCount)]
    [TestCase(RehearsalRecipeKind.DuctHeal, RehearsalWorksharingKind.None, -2, true, false, false,
        RehearsalRouteKind.Refused, null, RehearsalRouteReason.InvalidOptionCount)]
    public void Legality_gate_enforces_J1_and_ADR_0075_matrix_through_single_FactsForRecipe_path(
        RehearsalRecipeKind recipeKind,
        RehearsalWorksharingKind worksharing,
        int optionCount,
        bool workerAvailable,
        bool isReadOnly,
        bool isModifiable,
        RehearsalRouteKind expectedKind,
        RehearsalMethod? expectedMethod,
        RehearsalRouteReason expectedReason
    ) {
        var facts = RehearsalLegalityGate.FactsForRecipe(
            recipeKind, worksharing, optionCount, workerAvailable, isReadOnly, isModifiable);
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
    public void Unopened_restoration_is_honest_and_never_claims_rollback_or_confirmed() {
        var unopened = RehearsalRestorationEvaluator.Unopened(42);
        Assert.Multiple(() => {
            Assert.That(unopened.Opened, Is.False);
            Assert.That(unopened.RevisionBefore, Is.EqualTo(42));
            Assert.That(unopened.RevisionAfter, Is.EqualTo(42));
            Assert.That(unopened.Opaque, Is.False);
            Assert.That(unopened.RollbackSucceeded, Is.Null);
            Assert.That(unopened.Confirmed, Is.False);
            Assert.That(unopened.Residue, Is.Empty);
            Assert.That(unopened.ChecksPerformed, Is.EqualTo(new[] { "not-opened" }));
        });
    }

    [Test]
    public void Modified_element_digest_comparison_catches_dirty_second_edit_with_same_VersionGuid_and_uncomputable_digests() {
        var sameGuid = Guid.Parse("11111111-2222-3333-4444-555555555555");
        var beforeRow = new ElementVersionRow(100, "uid-100", sameGuid, -2008000, new ElementVersionBox(0, 0, 10, 10, 1, 11));
        var restoredRow = new ElementVersionRow(100, "uid-100", sameGuid, -2008000, new ElementVersionBox(0, 0, 10, 10, 1, 11));
        // Second unsaved edit keeps the exact same VersionGuid (ElementVersionProofTests.cs:184-188) while shifting the box.
        var driftedBoxRow = new ElementVersionRow(100, "uid-100", sameGuid, -2008000, new ElementVersionBox(0, 2, 10, 10, 3, 11));

        var clean = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = beforeRow },
            new Dictionary<long, ElementVersionRow?> { [100] = restoredRow },
            new Dictionary<long, string?> { [100] = "param-aaa" },
            new Dictionary<long, string?> { [100] = "param-aaa" });

        var boxMismatch = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = beforeRow },
            new Dictionary<long, ElementVersionRow?> { [100] = driftedBoxRow });

        var missingBefore = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = null },
            new Dictionary<long, ElementVersionRow?> { [100] = restoredRow });

        var missingAfter = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = beforeRow },
            new Dictionary<long, ElementVersionRow?> { [100] = null });

        var paramMismatch = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = beforeRow },
            new Dictionary<long, ElementVersionRow?> { [100] = restoredRow },
            new Dictionary<long, string?> { [100] = "param-aaa" },
            new Dictionary<long, string?> { [100] = "param-bbb" });

        var paramUncomputable = RehearsalRestorationEvaluator.CompareModifiedDigests(
            [100],
            new Dictionary<long, ElementVersionRow?> { [100] = beforeRow },
            new Dictionary<long, ElementVersionRow?> { [100] = restoredRow },
            new Dictionary<long, string?> { [100] = "param-aaa" },
            new Dictionary<long, string?> { [100] = null });

        var (incidentState, incidentRest, _) = RehearsalRestorationEvaluator.Evaluate(
            10, 14, opaque: true, rollbackSucceeded: true, isModifiableAfter: false, residue: boxMismatch, wasCancelled: false);

        Assert.Multiple(() => {
            Assert.That(clean, Is.Empty);
            Assert.That(boxMismatch.Single().Kind, Is.EqualTo("digest-mismatch"));
            Assert.That(missingBefore.Single().Kind, Is.EqualTo("digest-uncomputable"));
            Assert.That(missingAfter.Single().Kind, Is.EqualTo("digest-uncomputable"));
            Assert.That(paramMismatch.Single().Kind, Is.EqualTo("digest-mismatch"));
            Assert.That(paramUncomputable.Single().Kind, Is.EqualTo("digest-uncomputable"));
            Assert.That(incidentState, Is.EqualTo(RehearsalState.Incident));
            Assert.That(incidentRest.Confirmed, Is.False);
            Assert.That(incidentRest.Opened, Is.True);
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
            Assert.That(confirmedRest.Opened, Is.True);
            Assert.That(confirmedRest.Confirmed, Is.True);
            Assert.That(confirmedRest.RollbackSucceeded, Is.True);
            Assert.That(confirmedRest.Opaque, Is.True);
            Assert.That(confirmedRest.RevisionBefore, Is.EqualTo(10));
            Assert.That(confirmedRest.RevisionAfter, Is.EqualTo(14));
            Assert.That(confirmedRest.Residue, Is.Empty);
            Assert.That(confirmedRest.ChecksPerformed, Does.Contain("modified-element-geometry"));

            Assert.That(cancelledState, Is.EqualTo(RehearsalState.Cancelled));
            Assert.That(cancelledRest.Opened, Is.True);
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
                Assert.That(rest.Opened, Is.True);
                Assert.That(rest.Confirmed, Is.False);
                Assert.That(rest.Residue, Is.Not.Empty);
                Assert.That(rest.Reason, Is.Not.Null.And.Not.Empty);
            }
        });
    }

    [Test]
    public void Recipe_sha_is_always_computed_canonically_and_refuses_mismatched_caller_hash() {
        var req1 = new RehearsalRunRequest(
            RehearsalRecipeKind.DuctAssignFan,
            Run: "11111111-1111-1111-1111-111111111111",
            DuctAssignFan: new DuctAssignFanRequest(100, 200));
        var req2 = req1 with { Run = "22222222-2222-2222-2222-222222222222" };
        var edited = req1 with { DuctAssignFan = new DuctAssignFanRequest(100, 201) };

        var ok1 = RehearsalIdentityRules.VerifyOrComputeRecipeSha256(req1, out var sha1, out var err1);
        var ok2 = RehearsalIdentityRules.VerifyOrComputeRecipeSha256(req2 with { RecipeSha256 = sha1 }, out var sha2, out var err2);
        var okBad = RehearsalIdentityRules.VerifyOrComputeRecipeSha256(edited with { RecipeSha256 = sha1 }, out var shaEdited, out var errBad);

        var fence = new DocumentOpenFence("inc-1", "open-1", 1);
        var identity = new RehearsalRunIdentity(
            req1.Run!, sha1, new RehearsalAlternativeRef("alt-a", 2), "doc:model", fence, RevisionBefore: 10);
        var epoch = RehearsalIdentityRules.CreateEpoch(identity, revisionAfter: 14, opaque: true, new DateTime(2026, 12, 17, 12, 0, 0, DateTimeKind.Utc));

        Assert.Multiple(() => {
            Assert.That(ok1, Is.True);
            Assert.That(err1, Is.Null);
            Assert.That(sha1, Has.Length.EqualTo(64));
            Assert.That(ok2, Is.True);
            Assert.That(err2, Is.Null);
            Assert.That(sha2, Is.EqualTo(sha1));
            Assert.That(okBad, Is.False);
            Assert.That(shaEdited, Is.Not.EqualTo(sha1));
            Assert.That(errBad, Does.Contain(RehearsalIdentityRules.RecipeShaMismatchCode));
            Assert.That(epoch.Run, Is.EqualTo(identity.Run));
            Assert.That(epoch.RevisionBefore, Is.EqualTo(10));
            Assert.That(epoch.RevisionAfter, Is.EqualTo(14));
            Assert.That(epoch.Opaque, Is.True);
        });
    }

    [Test]
    public void RehearsalOutcome_wire_json_roundtrips_with_honest_stamps_and_expected_fields() {
        var fence = new DocumentOpenFence("inc-1", "open-1", 1);
        var confirmed = new RehearsalOutcome(
            Run: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            RecipeSha256: new string('a', 64),
            Alternative: new RehearsalAlternativeRef("alt-1", 3),
            DocumentKey: "path:C:/models/sample.rvt",
            OpeningFence: fence,
            Method: RehearsalMethod.InPlace,
            State: RehearsalState.Confirmed,
            Route: new RehearsalRoute(RehearsalRouteKind.InPlace, RehearsalMethod.InPlace, RehearsalRouteReason.None),
            Restoration: new RehearsalRestoration(true, 10, 14, Opaque: true, RollbackSucceeded: true, Confirmed: true, Residue: [], ChecksPerformed: ["rollback-status", "modified-element-geometry"]),
            Systems: [new DuctSystem(101, "EX 1", "ExhaustAir", true, 50, 0, 0.12839, [1, 2], [new DuctSection(1, 444.0, 0.05, [10, 11])])],
            Region: new SpaceStagingReceipt("tok-1", new SpaceStagedFile(new string('b', 64), 1024), [new SpaceStagedFile(new string('c', 64), 2048)], null),
            CreatedUniqueIds: ["uid-new-fitting-1"],
            CreatedElementIds: [4294967297],
            Epoch: new RehearsalEpoch("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "path:C:/models/sample.rvt", fence, 10, 14, true,
                new DateTime(2026, 12, 17, 17, 0, 0, DateTimeKind.Utc)));

        var refused = new RehearsalOutcome(
            Run: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
            RecipeSha256: new string('a', 64),
            Alternative: null,
            DocumentKey: "path:C:/models/ws.rvt",
            OpeningFence: fence,
            Method: null,
            State: RehearsalState.Refused,
            Route: new RehearsalRoute(RehearsalRouteKind.Refused, null, RehearsalRouteReason.WorksharedFileCentral, "workshared"),
            Restoration: RehearsalRestorationEvaluator.Unopened(10),
            Systems: [],
            Region: null,
            CreatedUniqueIds: [],
            CreatedElementIds: [],
            Epoch: null,
            Reason: "workshared");

        var confirmedJson = JsonConvert.SerializeObject(confirmed, WireJson);
        var confirmedObj = JObject.Parse(confirmedJson);
        var decoded = JsonConvert.DeserializeObject<RehearsalOutcome>(confirmedJson, WireJson);
        var refusedObj = JObject.Parse(JsonConvert.SerializeObject(refused, WireJson));

        Assert.Multiple(() => {
            Assert.That(confirmedObj["run"]?.Value<string>(), Is.EqualTo(confirmed.Run));
            Assert.That(confirmedObj["recipeSha256"]?.Value<string>(), Is.EqualTo(confirmed.RecipeSha256));
            Assert.That(confirmedObj["alternative"]?["id"]?.Value<string>(), Is.EqualTo("alt-1"));
            Assert.That(confirmedObj["alternative"]?["revision"]?.Value<int>(), Is.EqualTo(3));
            Assert.That(confirmedObj["method"]?.Value<string>(), Is.EqualTo("in-place"));
            Assert.That(confirmedObj["state"]?.Value<string>(), Is.EqualTo("confirmed"));
            Assert.That(confirmedObj["restoration"]?["opened"]?.Value<bool>(), Is.True);
            Assert.That(confirmedObj["restoration"]?["confirmed"]?.Value<bool>(), Is.True);
            Assert.That(confirmedObj["restoration"]?["checksPerformed"]?.Count(), Is.EqualTo(2));
            Assert.That(confirmedObj["epoch"]?["conservativeCacheInvalidationPreserved"], Is.Null);
            Assert.That(confirmedObj["region"]?["token"]?.Value<string>(), Is.EqualTo("tok-1"));
            Assert.That(confirmedObj["createdUniqueIds"]?[0]?.Value<string>(), Is.EqualTo("uid-new-fitting-1"));
            // A 64-bit ElementId travels as a JSON integer, never inferred from a UniqueId's spelling.
            Assert.That(confirmedObj["createdElementIds"]?[0]?.Value<long>(), Is.EqualTo(4294967297L));
            Assert.That(decoded, Is.Not.Null);
            Assert.That(decoded!.State, Is.EqualTo(RehearsalState.Confirmed));

            Assert.That(refusedObj["method"], Is.Null, "refused outcome must carry no method");
            Assert.That(refusedObj["restoration"]?["opened"]?.Value<bool>(), Is.False);
            Assert.That(refusedObj["restoration"]?["rollbackSucceeded"], Is.Null);
            Assert.That(refusedObj["restoration"]?["confirmed"]?.Value<bool>(), Is.False);
        });
    }
}
