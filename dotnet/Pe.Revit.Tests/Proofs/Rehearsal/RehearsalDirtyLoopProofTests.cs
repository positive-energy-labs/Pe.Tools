using Newtonsoft.Json.Linq;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;
using static Pe.Revit.Tests.PlacementFixture;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J1 Arm 4 · twenty rehearsals on a dirty model. The placement model is saved, then dirtied with two unsaved user
///     edits (the project name and a marked box). Each iteration opens a TransactionGroup, makes two rehearsal edits
///     (Solve a draft, convert it with Commit), deletes the draft (Cleanup), and rolls the group back. Every iteration
///     records whether the user's edits survived verbatim, the MEP state matches the pre-loop state, a route through
///     the rehearsed run reads no phantom obstacle, the DraftIdentity matches, the document stays modified, plus
///     latency, private bytes, managed heap, revision and route-cache reuse. After the loop the document closes
///     without saving and reopens to the saved state. Evidence: <c>arm-4-dirty-loop.json</c>.
/// </summary>
[TestFixture]
public sealed class RehearsalDirtyLoopProofTests {
    private const int Iterations = 20;
    private const string UserName = "PE rehearsal unsaved user edit", UserMark = "PE-REHEARSAL-USER";

    [Test]
    public void Twenty_rehearsals_on_a_dirty_model_keep_the_user_edits(UIApplication ui) => Probe.Run("4-dirty-loop", p => {
        using var tracker = new DocumentTracker(ui);
        DocumentCacheMaintenance.Wire(tracker);
        SpaceWorld.Wire(tracker);
        var root = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("rehearse-4");
        var path = Path.Combine(root, "dirty.rvt");
        PlacementFixture? f = null, reopened = null;
        try {
            f = p.Phase("model_open", () => new PlacementFixture(ui, root));
            var terminal = f.Terminal();
            f.Doc.SaveAs(path);
            var savedName = f.Doc.ProjectInformation.Name;
            // Close before hashing so Revit's exclusive file handle on dirty.rvt does not block Sha256,
            // then reopen to start the dirty-model loop from the exact saved on-disk bytes.
            f.Dispose();
            f = null;
            var savedSha = Rehearse.Sha256(path);
            f = p.Phase("model_open", () => new PlacementFixture(ui, root, path));
            var doc = f.Doc;
            f.Edit(() => {
                doc.ProjectInformation.Name = UserName;
                var box = f.Box(new XYZ(-30, -30, 0), new XYZ(-28, -28, 2));
                box.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(UserMark);
            });
            Assert.That(doc.IsModified, Is.True, "the loop must start dirty");
            var user = UserEdits(doc);
            var mep = f.Snapshot();
            var draftBefore = Draft(f);
            var intent = f.Intent(terminals: [terminal]);
            var z = f.Z;
            var corridor = new RouteRequest([-2, -3, z - 2, 22, 3, z + 2],
                new RoutePort([0, 0, z], [1, 0, 0], 1), new RoutePort([20, 0, z], [-1, 0, 0], 1),
                1, 0.67, 0.1, 0.5, 1, CheckPolyline: [[0, 0, z], [20, 0, z]]);
            var rows = new JArray();
            var latencies = new List<double>();
            int lost = 0, phantoms = 0, reused = 0, notReused = 0, unrestored = 0, notModified = 0, draftMismatch = 0;
            for (var i = 0; i < Iterations; i++) {
                var watch = System.Diagnostics.Stopwatch.StartNew();
                string? solved = null;
                JToken converted = JValue.CreateNull();
                int deleted = -1;
                JToken draftInside = JValue.CreateNull();
                p.Phase("work", () => {
                    using var group = new TransactionGroup(doc, "PE rehearsal iteration");
                    Assert.That(group.Start(), Is.EqualTo(TransactionStatus.Started));
                    solved = f.Solve(intent);
                    // A refused conversion is a finding for this iteration, kept as data; the group still rolls back.
                    converted = p.Read("convert", () => f.Write(f.Placer.Commit));
                    draftInside = Draft(f);
                    deleted = int.Parse(f.Write(() => f.Placer.Cleanup().ToString()), System.Globalization.CultureInfo.InvariantCulture);
                    Assert.That(group.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
                });
                var ms = watch.Elapsed.TotalMilliseconds;
                latencies.Add(ms);
                var route = p.Phase("route", () => Routing.Route(doc, corridor));
                var options = route.Certified.Concat(route.Advisory).ToList();
                var phantom = options.Count(o => o.Verdict == RouteVerdict.Blocked && o.Obstacle is { } hit
                    && (doc.GetElement(hit.SubjectUniqueId) is not { } e || Tag(e) is DraftTag or KeptTag));
                var userNow = UserEdits(doc);
                var survived = JToken.DeepEquals(user, userNow);
                var restored = f.Snapshot().SequenceEqual(mep);
                var draftNow = Draft(f);
                var draftOk = JToken.DeepEquals(draftBefore, draftNow);
                var memory = Probe.Memory();
                lost += survived ? 0 : 1;
                phantoms += phantom;
                unrestored += restored ? 0 : 1;
                notModified += doc.IsModified ? 0 : 1;
                draftMismatch += draftOk ? 0 : 1;
                if (route.Evidence.Reused) reused++; else notReused++;
                rows.Add(new JObject {
                    ["i"] = i,
                    ["ms"] = ms,
                    ["solve_report_head"] = solved is null ? null : solved.Length > 200 ? solved.Substring(0, 200) : solved,
                    ["convert_committed"] = converted.Type == JTokenType.String && converted.Value<string>()!.Contains("COMMITTED.", StringComparison.Ordinal)
                                            && !converted.Value<string>()!.Contains("NOT COMMITTED", StringComparison.Ordinal),
                    ["convert_report_head"] = converted.Type == JTokenType.String
                        ? converted.Value<string>()!.Substring(0, Math.Min(200, converted.Value<string>()!.Length)) : converted,
                    ["draft_inside"] = draftInside,
                    ["draft_elements_deleted"] = deleted,
                    ["draft_identity_matches"] = draftOk,
                    ["user_edits_survived"] = survived,
                    ["mep_restored"] = restored,
                    ["phantom_obstacles"] = phantom,
                    ["route_verdicts"] = new JArray(options.Select(o => $"{o.Verdict}:{o.Obstacle?.SubjectUniqueId}")),
                    ["route_reused"] = route.Evidence.Reused,
                    ["route_rebase"] = route.Evidence.Rebase?.Kind.ToString(),
                    ["route_refusal"] = route.Refusal,
                    ["is_modified"] = doc.IsModified,
                    ["revision"] = p.Read("revision", () => PeDocumentIdentity.Observe(doc).Revision),
                    ["private_bytes"] = memory.Private,
                    ["managed_bytes"] = memory.Managed
                });
            }
            p.Body["iterations"] = rows;
            p.Body["latency_ms"] = Rehearse.Percentiles(latencies);
            p.Body["lost_user_edits"] = lost;
            p.Body["phantom_obstacles"] = phantoms;
            p.Body["unrestored_iterations"] = unrestored;
            p.Body["not_modified_iterations"] = notModified;
            p.Body["draft_identity_mismatches"] = draftMismatch;
            p.Body["cache"] = new JObject { ["route_reused"] = reused, ["route_not_reused"] = notReused };
            p.Body["memory_drift"] = new JObject {
                ["private_bytes_first"] = rows.First()["private_bytes"], ["private_bytes_last"] = rows.Last()["private_bytes"],
                ["managed_bytes_first"] = rows.First()["managed_bytes"], ["managed_bytes_last"] = rows.Last()["managed_bytes"]
            };

            // Close without saving, reopen: the disk holds the saved state, not the user's unsaved edits or any rehearsal.
            p.Phase("close", () => f.Dispose());
            f = null;
            var shaAfterClose = Rehearse.Sha256(path);
            reopened = p.Phase("model_open", () => new PlacementFixture(ui, root, path));
            var recovery = new JObject {
                ["file_unchanged"] = shaAfterClose == savedSha,
                ["project_name_saved"] = reopened.Doc.ProjectInformation.Name == savedName,
                ["user_box_absent"] = !Marked(reopened.Doc).Any(),
                ["draft_absent"] = reopened.Placeholders.Length == 0 && reopened.Real.Length == 0,
                ["is_modified"] = reopened.Doc.IsModified
            };
            p.Body["recovery"] = recovery;
            var recovered = recovery["file_unchanged"]!.Value<bool>() && recovery["project_name_saved"]!.Value<bool>()
                            && recovery["user_box_absent"]!.Value<bool>() && recovery["draft_absent"]!.Value<bool>()
                            && !recovery["is_modified"]!.Value<bool>();
            p.Body["restored_clean"] = unrestored == 0 && lost == 0 && draftMismatch == 0 && recovered;
            p.Body["counters"] = new JObject {
                ["iterations"] = rows.Count, ["elements"] = mep.Length,
                ["route_reused"] = reused, ["route_not_reused"] = notReused
            };
            Assert.Multiple(() => {
                Assert.That(lost, Is.Zero, "a rehearsal iteration lost an unsaved user edit");
                Assert.That(phantoms, Is.Zero, "a rolled-back draft still blocks a route");
                Assert.That(unrestored, Is.Zero, "an iteration left MEP residue");
                Assert.That(notModified, Is.Zero, "the pre-existing dirty state was lost");
                Assert.That(draftMismatch, Is.Zero, "DraftIdentity differs from the pre-loop state after restore");
                Assert.That(recovered, Is.True, recovery.ToString());
            });
        } finally {
            Rehearse.Cleanup(("close loop document", () => f?.Dispose()), ("close reopened document", () => reopened?.Dispose()),
                Rehearse.Delete(root));
        }
    });

    private static IEnumerable<Element> Marked(Document doc) => new FilteredElementCollector(doc).WhereElementIsNotElementType()
        .Where(e => e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() == UserMark);

    /// <summary>The two unsaved user edits, verbatim: the project name and the marked box's id, bounds and comment.</summary>
    private static JObject UserEdits(Document doc) => new() {
        ["project_name"] = doc.ProjectInformation.Name,
        ["boxes"] = new JArray(Marked(doc).Select(e => new JObject {
            ["unique_id"] = e.UniqueId,
            ["bounds"] = e.get_BoundingBox(null) is { } b ? $"{Rehearse.At(b.Min)} {Rehearse.At(b.Max)}" : null
        }))
    };

    private static JToken Draft(PlacementFixture f) => f.Record is { } r
        ? new JObject { ["generation"] = r.Generation, ["intent"] = r.IntentName }
        : JValue.CreateNull();
}
