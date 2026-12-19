using NUnit.Framework;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     The duct write guard's judgement (raze MAP R4), pure: the native door measures the model and derives its coverage,
///     and hands both here. Every case is a way a stale, incomplete or malformed proposal could reach a write.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardTests {
    private static readonly DocumentOpenFence Fence = new("incarnation-1", "open-1", 1);
    private static readonly DuctDocumentExpect Doc = new("doc-key", "source-key", Fence);
    private static readonly string Fitting = State("type=1;at=1,2,3", "1:End@1,2,3/sys=7", "server=x", "i5=0.25", "r9=880");
    private static readonly string Moved = State("type=1;at=1.1,2,3", "1:End@1.1,2,3/sys=7", "server=x", "i5=0.25", "r9=880");
    private static readonly string Duct = State("type=2;ends=0,0,0|1,2,3", "0:End@0,0,0;1:End@1,2,3", "", "i7=12", "");
    private static readonly string Store = DuctWriteState.Store("{\"version\":3,\"workRevision\":4}");

    private static readonly Dictionary<long, (string UniqueId, string State)> Model = new() {
        [10] = ("u-10", Fitting),
        [11] = ("u-11", Duct)
    };

    private static string State(string place, string ports, string loss, string values, string readOnly) =>
        DuctWriteState.Compose(place, ports, loss, values, readOnly);

    private static DuctTargetExpect T(long id, string uniqueId, string state) => new(id, uniqueId, state);

    private static DuctWriteExpect Expect(params DuctTargetExpect[] targets) => new(Doc, Store, targets);

    private static DuctWriteCoverage Covers(params long[] ids) => new(ids);

    private static IReadOnlyList<DuctGuardFinding> Judge(DuctWriteExpect? expect, DuctWriteCoverage coverage,
        IReadOnlyDictionary<long, (string, string)>? model = null, DuctDocumentExpect? doc = null, string? store = null,
        bool unidentified = false) {
        var live = model ?? Model;
        return DuctWriteGuard.Judge(expect, unidentified ? null : doc ?? Doc, store ?? Store, coverage,
            id => live.TryGetValue(id, out var v) ? v : null);
    }

    [Test]
    public void An_unchanged_model_passes() =>
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), Covers(10, 11)), Is.Empty);

    [Test]
    public void A_missing_expectation_refuses_before_anything_else() {
        var findings = Judge(null, Covers(10));
        Assert.That(findings.Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCode.ExpectMissing }));
        Assert.That(DuctWriteGuard.Refusal(findings), Does.Contain("[expect-missing]"));
    }

    [Test]
    public void A_malformed_expectation_refuses_as_incomplete_and_never_throws() {
        // Wire JSON may leave any reference null; each malformation is named and nothing else is judged.
        DuctWriteExpect[] malformed = [
            new(null!, Store, [T(10, "u-10", Fitting)]),
            new(Doc with { Fence = null! }, Store, [T(10, "u-10", Fitting)]),
            new(Doc with { Fence = Fence with { OpenId = "" } }, Store, [T(10, "u-10", Fitting)]),
            new(Doc, null!, [T(10, "u-10", Fitting)]),
            new(Doc, "not-a-store", [T(10, "u-10", Fitting)]),
            new(Doc, Store, null!),
            new(Doc, Store, [null!]),
            new(Doc, Store, [T(10, null!, Fitting)]),
            new(Doc, Store, [T(10, "u-10", null!)]),
            new(Doc, Store, [T(10, "u-10", "abc.def")]),
            // A four-part state from an older measurement is not a measured state.
            new(Doc, Store, [T(10, "u-10", string.Join(".", Fitting.Split('.').Take(4)))])
        ];
        foreach (var expect in malformed) {
            var findings = Judge(expect, Covers(10));
            Assert.That(findings, Is.Not.Empty);
            Assert.That(findings.Select(f => f.Code), Is.All.EqualTo(DuctGuardCode.ExpectIncomplete));
        }
    }

    [Test]
    public void An_unidentified_live_document_refuses() =>
        Assert.That(Judge(Expect(T(10, "u-10", Fitting)), Covers(10), unidentified: true).Single().Code,
            Is.EqualTo(DuctGuardCode.DocumentUnavailable));

    [Test]
    public void Another_document_opening_or_source_is_refused() {
        var expect = Expect(T(10, "u-10", Fitting));
        foreach (var other in new[] {
                     Doc with { Key = "other-key" },
                     Doc with { Source = "saved-as" },
                     Doc with { Fence = Fence with { OpenId = "open-2" } },
                     Doc with { Fence = Fence with { IncarnationId = "incarnation-2" } },
                     Doc with { Fence = Fence with { KeyEpoch = 2 } }
                 })
            Assert.That(Judge(expect, Covers(10), doc: other).Single().Code, Is.EqualTo(DuctGuardCode.DocumentMismatch));
    }

    [Test]
    public void An_incomplete_coverage_refuses() {
        var finding = Judge(Expect(T(10, "u-10", Fitting)), new DuctWriteCoverage([10], "element 10 port 2 could not be read")).Single();
        Assert.That((finding.Code, finding.Message), Is.EqualTo((DuctGuardCode.CoverageIncomplete,
            "this write cannot establish everything it reads: element 10 port 2 could not be read")));
    }

    [Test]
    public void A_moved_target_is_refused_and_names_what_moved() {
        var moved = new Dictionary<long, (string, string)>(Model) { [10] = ("u-10", Moved) };
        var findings = Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), Covers(10, 11), moved);
        Assert.That(findings, Has.Count.EqualTo(1));
        Assert.That(findings[0].Code, Is.EqualTo(DuctGuardCode.TargetEvidenceStale));
        Assert.That(findings[0].Id, Is.EqualTo(10));
        Assert.That(findings[0].Message, Does.EndWith("(location or type, connectors)"));
    }

    [Test]
    public void A_changed_before_value_is_refused_as_parameter_values() {
        var edited = new Dictionary<long, (string, string)>(Model) {
            [10] = ("u-10", State("type=1;at=1,2,3", "1:End@1,2,3/sys=7", "server=x", "i5=0.30", "r9=880"))
        };
        Assert.That(Judge(Expect(T(10, "u-10", Fitting)), Covers(10), edited).Single().Message, Does.EndWith("(parameter values)"));
    }

    [Test]
    public void A_changed_read_only_value_system_membership_or_inactive_loss_entity_refuses() {
        var changes = new Dictionary<string, string> {
            ["read-only values"] = State("type=1;at=1,2,3", "1:End@1,2,3/sys=7", "server=x", "i5=0.25", "r9=900"),
            ["connectors"] = State("type=1;at=1,2,3", "1:End@1,2,3/sys=8", "server=x", "i5=0.25", "r9=880"),
            ["loss method"] = State("type=1;at=1,2,3", "1:End@1,2,3/sys=7", "server=x;inactive{Coefficient=0.2;}", "i5=0.25", "r9=880")
        };
        foreach (var (part, state) in changes) {
            var live = new Dictionary<long, (string, string)>(Model) { [10] = ("u-10", state) };
            Assert.That(Judge(Expect(T(10, "u-10", Fitting)), Covers(10), live).Single().Message, Does.EndWith($"({part})"));
        }
    }

    [Test]
    public void A_declared_input_the_door_does_not_require_is_still_checked() {
        var moved = new Dictionary<long, (string, string)>(Model) { [11] = ("u-11", Moved) };
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), Covers(10), moved).Single().Id, Is.EqualTo(11));
    }

    [Test]
    public void A_required_input_the_caller_omitted_is_uncovered() {
        var finding = Judge(Expect(T(10, "u-10", Fitting)), Covers(10, 11)).Single();
        Assert.That((finding.Code, finding.Id), Is.EqualTo((DuctGuardCode.TargetUncovered, (long?)11)));
    }

    [Test]
    public void An_empty_target_list_cannot_cover_a_write() =>
        Assert.That(Judge(Expect(), Covers(10)).Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCode.TargetUncovered }));

    [Test]
    public void A_store_only_write_needs_no_target() =>
        Assert.That(Judge(Expect(), Covers()), Is.Empty);

    [Test]
    public void A_duplicated_target_is_refused() =>
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(10, "u-10", Fitting)), Covers(10)).Select(f => f.Code),
            Is.EqualTo(new[] { DuctGuardCode.TargetDuplicate }));

    [Test]
    public void A_deleted_or_reused_id_is_missing() {
        var reused = new Dictionary<long, (string, string)> { [10] = ("u-other", Fitting) };
        var findings = Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), Covers(10, 11), reused);
        Assert.That(findings.Select(f => (f.Code, f.Id)), Is.EqualTo(new[] {
            (DuctGuardCode.TargetMissing, (long?)10), (DuctGuardCode.TargetMissing, (long?)11)
        }));
    }

    [Test]
    public void A_changed_store_is_refused() {
        Assert.That(Judge(Expect(T(10, "u-10", Fitting)), Covers(10), store: DuctWriteState.Store("{\"workRevision\":5}")).Single().Code,
            Is.EqualTo(DuctGuardCode.StoreStale));
        Assert.That(DuctWriteState.Store(null), Is.EqualTo(DuctWriteState.Absent));
    }

    [Test]
    public void Every_finding_is_reported_not_only_the_first() {
        var moved = new Dictionary<long, (string, string)> { [10] = ("u-10", Moved) };
        var findings = Judge(Expect(T(10, "u-10", Fitting)), new DuctWriteCoverage([10, 11], "unread port"), moved,
            store: DuctWriteState.Absent, doc: Doc with { Source = "saved-as" });
        Assert.That(findings.Select(f => f.Code), Is.EquivalentTo(new[] {
            DuctGuardCode.DocumentMismatch, DuctGuardCode.CoverageIncomplete, DuctGuardCode.StoreStale,
            DuctGuardCode.TargetUncovered, DuctGuardCode.TargetEvidenceStale
        }));
    }

    [Test]
    public void A_state_is_five_twelve_digit_parts() {
        Assert.That(Fitting, Does.Match("^[0-9a-f]{12}(\\.[0-9a-f]{12}){4}$"));
        Assert.That(DuctWriteState.WellFormed(Fitting), Is.True);
        Assert.That(DuctWriteState.Changed(Fitting, Fitting), Is.Empty);
        Assert.That(DuctWriteState.WellFormedStore(DuctWriteState.Absent) && DuctWriteState.WellFormedStore(Store), Is.True);
    }
}
