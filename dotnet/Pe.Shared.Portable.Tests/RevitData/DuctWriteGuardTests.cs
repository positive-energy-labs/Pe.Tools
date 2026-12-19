using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     The duct write guard's judgement (raze MAP R4), pure: the native door measures the model and hands the live
///     values here. Every case is a way a stale or incomplete proposal could reach a write.
/// </summary>
[TestFixture]
public sealed class DuctWriteGuardTests {
    private static readonly DuctDocumentExpect Doc = new("doc-key", "source-key");
    private static readonly string Fitting = DuctWriteState.Compose("type=1;at=1,2,3", "1:End@1,2,3", "server=x", "i5=0.25");
    private static readonly string Moved = DuctWriteState.Compose("type=1;at=1.1,2,3", "1:End@1.1,2,3", "server=x", "i5=0.25");
    private static readonly string Duct = DuctWriteState.Compose("type=2;ends=0,0,0|1,2,3", "0:End@0,0,0;1:End@1,2,3", "", "i7=12");
    private static readonly string Store = DuctWriteState.Store("{\"version\":3,\"workRevision\":4}");

    private static readonly Dictionary<long, (string UniqueId, string State)> Model = new() {
        [10] = ("u-10", Fitting),
        [11] = ("u-11", Duct)
    };

    private static DuctTargetExpect T(long id, string uniqueId, string state) => new(id, uniqueId, state);

    private static DuctWriteExpect Expect(params DuctTargetExpect[] targets) => new(Doc, Store, targets);

    private static IReadOnlyList<DuctGuardFinding> Judge(DuctWriteExpect? expect, IReadOnlyCollection<long> required,
        IReadOnlyDictionary<long, (string, string)>? model = null, DuctDocumentExpect? doc = null, string? store = null) {
        var live = model ?? Model;
        return DuctWriteGuard.Judge(expect, doc ?? Doc, store ?? Store, required, id => live.TryGetValue(id, out var v) ? v : null);
    }

    [Test]
    public void An_unchanged_model_passes() =>
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), [10, 11]), Is.Empty);

    [Test]
    public void A_missing_expectation_refuses_before_anything_else() {
        var findings = Judge(null, [10]);
        Assert.That(findings.Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCode.ExpectMissing }));
        Assert.That(DuctWriteGuard.Refusal(findings), Does.Contain("[expect-missing]"));
    }

    [Test]
    public void A_moved_target_is_refused_and_names_what_moved() {
        var moved = new Dictionary<long, (string, string)>(Model) { [10] = ("u-10", Moved) };
        var findings = Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), [10, 11], moved);
        Assert.That(findings, Has.Count.EqualTo(1));
        Assert.That(findings[0].Code, Is.EqualTo(DuctGuardCode.TargetEvidenceStale));
        Assert.That(findings[0].Id, Is.EqualTo(10));
        Assert.That(findings[0].Message, Does.Contain("location or type").And.Contain("connectors").And.Not.Contain("parameter values"));
    }

    [Test]
    public void A_changed_before_value_is_refused_as_parameter_values() {
        var edited = new Dictionary<long, (string, string)>(Model) {
            [10] = ("u-10", DuctWriteState.Compose("type=1;at=1,2,3", "1:End@1,2,3", "server=x", "i5=0.30"))
        };
        var finding = Judge(Expect(T(10, "u-10", Fitting)), [10], edited).Single();
        Assert.That(finding.Message, Does.EndWith("(parameter values)"));
    }

    [Test]
    public void A_read_only_input_that_changed_also_refuses() {
        // 11 is a decision input the caller chose to declare; the write does not require it, but a declared state is checked.
        var moved = new Dictionary<long, (string, string)>(Model) { [11] = ("u-11", Moved) };
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), [10], moved).Single().Id, Is.EqualTo(11));
    }

    [Test]
    public void A_required_target_the_caller_omitted_is_uncovered() {
        var finding = Judge(Expect(T(10, "u-10", Fitting)), [10, 11]).Single();
        Assert.That((finding.Code, finding.Id), Is.EqualTo((DuctGuardCode.TargetUncovered, (long?)11)));
    }

    [Test]
    public void An_empty_target_list_cannot_cover_a_write() =>
        Assert.That(Judge(Expect(), [10]).Select(f => f.Code), Is.EqualTo(new[] { DuctGuardCode.TargetUncovered }));

    [Test]
    public void A_duplicated_target_is_refused() =>
        Assert.That(Judge(Expect(T(10, "u-10", Fitting), T(10, "u-10", Fitting)), [10]).Select(f => f.Code),
            Is.EqualTo(new[] { DuctGuardCode.TargetDuplicate }));

    [Test]
    public void A_deleted_or_reused_id_is_missing() {
        var reused = new Dictionary<long, (string, string)> { [10] = ("u-other", Fitting) };
        var findings = Judge(Expect(T(10, "u-10", Fitting), T(11, "u-11", Duct)), [10, 11], reused);
        Assert.That(findings.Select(f => (f.Code, f.Id)), Is.EqualTo(new[] {
            (DuctGuardCode.TargetMissing, (long?)10), (DuctGuardCode.TargetMissing, (long?)11)
        }));
    }

    [Test]
    public void Another_document_or_source_is_refused() {
        var expect = Expect(T(10, "u-10", Fitting));
        Assert.That(Judge(expect, [10], doc: new("other-key", "source-key")).Single().Code, Is.EqualTo(DuctGuardCode.DocumentMismatch));
        Assert.That(Judge(expect, [10], doc: new("doc-key", "saved-as")).Single().Code, Is.EqualTo(DuctGuardCode.DocumentMismatch));
    }

    [Test]
    public void A_changed_store_is_refused() {
        Assert.That(Judge(Expect(T(10, "u-10", Fitting)), [10], store: DuctWriteState.Store("{\"workRevision\":5}")).Single().Code,
            Is.EqualTo(DuctGuardCode.StoreStale));
        Assert.That(DuctWriteState.Store(null), Is.EqualTo(DuctWriteState.Absent));
    }

    [Test]
    public void Every_finding_is_reported_not_only_the_first() {
        var moved = new Dictionary<long, (string, string)> { [10] = ("u-10", Moved) };
        var findings = Judge(Expect(T(10, "u-10", Fitting)), [10, 11], moved, store: DuctWriteState.Absent);
        Assert.That(findings.Select(f => f.Code), Is.EquivalentTo(new[] {
            DuctGuardCode.StoreStale, DuctGuardCode.TargetUncovered, DuctGuardCode.TargetEvidenceStale
        }));
    }

    [Test]
    public void A_state_is_four_twelve_digit_parts_and_compares_part_by_part() {
        Assert.That(Fitting, Does.Match("^[0-9a-f]{12}(\\.[0-9a-f]{12}){3}$"));
        Assert.That(DuctWriteState.Changed(Fitting, Fitting), Is.Empty);
        Assert.That(DuctWriteState.Changed(Fitting, "garbage"), Is.EqualTo(DuctWriteState.Parts));
    }
}
