using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Ducts;

// The native write guard's contract (raze MAP R4, Rule contract 2-3). A duct write states what the model looked like
// when its proposal was decided: the opening it was read from, the provenance store's bytes and the measured state of
// every element its reads measured. The native door derives what it depends on, measures the same things again before
// any transaction and refuses the whole write on any difference. It never decides an engineering rule; it only compares.

/// <summary>
///     What a duct write expects to find. Document is the opening the proposal read. Store is
///     <see cref="DuctWriteState.Store" /> of the `_PE_DuctLosses` bytes the proposal read. Targets are every element the
///     proposal's reads measured, each with its <c>State</c>; the native door requires the ones it derives itself
///     (<see cref="DuctWriteCoverage" />) and checks every one it is given.
/// </summary>
public sealed record DuctWriteExpect(DuctDocumentExpect Document, string Store, IReadOnlyList<DuctTargetExpect> Targets);

/// <summary>
///     The opening a proposal read: SDK document key, basis source and open fence. The change revision stays the
///     dispatcher's exact check (`ProductOpDispatcher`), so a stale target is still refused for its own evidence.
/// </summary>
public sealed record DuctDocumentExpect(string Key, string Source, DocumentOpenFence Fence);

/// <summary>One element the proposal read: its id, UniqueId and the snapshot's measured <c>State</c>.</summary>
public sealed record DuctTargetExpect(long Id, string UniqueId, string State);

/// <summary>
///     What a write door derives it depends on, from its own request and the live model: every element it writes and every
///     element its decision reads. Incomplete says why the door could not finish deriving them; the write then refuses.
/// </summary>
public sealed record DuctWriteCoverage(IReadOnlyCollection<long> Required, string? Incomplete = null);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctGuardCode {
    /// <summary>The request carries no expectation: nothing says what the proposal saw.</summary>
    [EnumMember(Value = "expect-missing")] ExpectMissing,
    /// <summary>The expectation is malformed: a field is empty, a target is null, or a state is not a measured state.</summary>
    [EnumMember(Value = "expect-incomplete")] ExpectIncomplete,
    /// <summary>The live document has no SDK identity, so no opening can be matched.</summary>
    [EnumMember(Value = "document-unavailable")] DocumentUnavailable,
    /// <summary>The write is aimed at a different document, opening or source.</summary>
    [EnumMember(Value = "document-mismatch")] DocumentMismatch,
    /// <summary>The door could not derive everything its decision reads (an unreadable or truncated walk).</summary>
    [EnumMember(Value = "coverage-incomplete")] CoverageIncomplete,
    /// <summary>The provenance store's bytes differ from the ones the proposal read.</summary>
    [EnumMember(Value = "store-stale")] StoreStale,
    /// <summary>One element is listed twice.</summary>
    [EnumMember(Value = "target-duplicate")] TargetDuplicate,
    /// <summary>An element the write needs (a written element or a decision input) has no expectation.</summary>
    [EnumMember(Value = "target-uncovered")] TargetUncovered,
    /// <summary>The element is gone, or its id now names another element.</summary>
    [EnumMember(Value = "target-missing")] TargetMissing,
    /// <summary>The element's measured state differs from the proposal's: a hand edit, or another write.</summary>
    [EnumMember(Value = "target-evidence-stale")] TargetEvidenceStale
}

/// <summary>One reason the guard refuses, with the element it names when there is one.</summary>
public sealed record DuctGuardFinding(DuctGuardCode Code, long? Id, string Message);

/// <summary>
///     The measured state of one element as a short fingerprint in five parts, `place.ports.loss.values.readonly`, each
///     the first 12 hex digits of a SHA-256. Place is the type, location, flips, a system's base and a duct type's cap
///     rule; ports the HVAC connectors (origin, frame, size, system membership, what each touches); loss the loss method
///     and every loss server entity the element holds, active or not, and a terminal's assigned drop; values every
///     editable instance and type parameter (every before-value a write overwrites, shared type values included);
///     readonly every read-only instance and type parameter Revit reports. Revit measures it (`DuctSnapshots.TargetState`);
///     this type only composes and compares.
/// </summary>
public static class DuctWriteState {
    public const string Absent = "absent";

    public static readonly IReadOnlyList<string> Parts = ["location or type", "connectors", "loss method", "parameter values", "read-only values"];

    public static string Compose(string place, string ports, string loss, string values, string readOnly) =>
        string.Join(".", new[] { place, ports, loss, values, readOnly }.Select(Hash));

    /// <summary>The store's fingerprint: <see cref="Absent" /> when the model has no record, else a hash of its raw bytes.</summary>
    public static string Store(string? raw) => raw is null ? Absent : Hash(raw);

    /// <summary>Whether a string is a measured state: one 12-hex hash per part.</summary>
    public static bool WellFormed(string? state) =>
        state?.Split('.') is { } parts && parts.Length == Parts.Count && parts.All(Hex12);

    /// <summary>Whether a string is a store fingerprint.</summary>
    public static bool WellFormedStore(string? store) => store == Absent || Hex12(store);

    /// <summary>Which parts of a state moved; both states are well formed (<see cref="WellFormed" />).</summary>
    public static IReadOnlyList<string> Changed(string expected, string live) {
        var (was, now) = (expected.Split('.'), live.Split('.'));
        return Parts.Where((_, i) => !string.Equals(was[i], now[i], StringComparison.Ordinal)).ToList();
    }

    private static bool Hex12(string? text) => text is { Length: 12 } && text.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static string Hash(string canonical) {
        using var sha = SHA256.Create();
        var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(canonical));
        return string.Concat(bytes.Take(6).Select(b => b.ToString("x2")));
    }
}

/// <summary>
///     The one place a duct write's expectation is judged (pure, so it is proven without Revit). It fails closed: no
///     expectation, a malformed one, an unidentifiable live document or an incomplete coverage each refuse. Then the
///     opening matches, the store matches, no element is listed twice, every required element is listed, and every
///     listed element still exists under its UniqueId with the same state. Every finding is returned, so a refusal
///     names everything that moved, not only the first.
/// </summary>
public static class DuctWriteGuard {
    /// <param name="expect">The request's expectation; null refuses.</param>
    /// <param name="document">The live opening; null when the document has no SDK identity, which refuses.</param>
    /// <param name="store">The live store fingerprint (<see cref="DuctWriteState.Store" />).</param>
    /// <param name="coverage">What the door derived it writes and reads.</param>
    /// <param name="live">The live element: its UniqueId and measured state, or null when the id resolves to nothing.</param>
    public static IReadOnlyList<DuctGuardFinding> Judge(
        DuctWriteExpect? expect,
        DuctDocumentExpect? document,
        string store,
        DuctWriteCoverage coverage,
        Func<long, (string UniqueId, string State)?> live
    ) {
        if (expect is null)
            return [new(DuctGuardCode.ExpectMissing, null,
                "the request states no expectation of the model (expect); read ducts.snapshot and send its opening, store and element states")];
        if (Malformed(expect) is { Count: > 0 } malformed)
            return malformed.Select(reason => new DuctGuardFinding(DuctGuardCode.ExpectIncomplete, null, reason)).ToList();

        var findings = new List<DuctGuardFinding>();
        if (document is null)
            findings.Add(new(DuctGuardCode.DocumentUnavailable, null, "this document has no SDK identity, so the proposal's opening cannot be matched"));
        else if (!string.Equals(expect.Document.Key, document.Key, StringComparison.Ordinal)
                 || !string.Equals(expect.Document.Source, document.Source, StringComparison.Ordinal)
                 || expect.Document.Fence != document.Fence)
            findings.Add(new(DuctGuardCode.DocumentMismatch, null,
                $"the proposal read {Opening(expect.Document)}; this is {Opening(document)}"));
        if (coverage.Incomplete is { } incomplete)
            findings.Add(new(DuctGuardCode.CoverageIncomplete, null, $"this write cannot establish everything it reads: {incomplete}"));
        if (!string.Equals(expect.Store, store, StringComparison.Ordinal))
            findings.Add(new(DuctGuardCode.StoreStale, null,
                $"the duct loss store changed since the proposal read it (expected {expect.Store}, now {store})"));

        var targets = expect.Targets;
        findings.AddRange(targets.GroupBy(t => t.Id).Where(g => g.Count() > 1).OrderBy(g => g.Key)
            .Select(g => new DuctGuardFinding(DuctGuardCode.TargetDuplicate, g.Key, $"element {g.Key} is listed {g.Count()} times")));
        var listed = new HashSet<long>(targets.Select(t => t.Id));
        findings.AddRange(coverage.Required.Distinct().Where(id => !listed.Contains(id)).OrderBy(id => id)
            .Select(id => new DuctGuardFinding(DuctGuardCode.TargetUncovered, id,
                $"element {id} is written or read by this write but has no expected state")));

        foreach (var target in targets.GroupBy(t => t.Id).Select(g => g.First()).OrderBy(t => t.Id)) {
            if (live(target.Id) is not { } now) {
                findings.Add(new(DuctGuardCode.TargetMissing, target.Id, $"element {target.Id} is no longer in the model"));
                continue;
            }
            if (!string.Equals(now.UniqueId, target.UniqueId, StringComparison.Ordinal)) {
                findings.Add(new(DuctGuardCode.TargetMissing, target.Id,
                    $"element {target.Id} is now {now.UniqueId}, not the {target.UniqueId} the proposal read"));
                continue;
            }
            if (!string.Equals(now.State, target.State, StringComparison.Ordinal))
                findings.Add(new(DuctGuardCode.TargetEvidenceStale, target.Id,
                    $"element {target.Id} changed since the proposal ({string.Join(", ", DuctWriteState.Changed(target.State, now.State))})"));
        }
        return findings;
    }

    /// <summary>One sentence for every finding; null when there are none.</summary>
    public static string? Refusal(IReadOnlyList<DuctGuardFinding> findings) =>
        findings.Count == 0
            ? null
            : "the model differs from what this write was proposed against, so nothing was written: "
              + string.Join("; ", findings.Select(f => $"[{EnumWire(f.Code)}] {f.Message}"))
              + ". Read and plan again.";

    // Wire JSON can leave any reference null whatever the record's annotations say, so each is checked here.
    private static List<string> Malformed(DuctWriteExpect expect) {
        var reasons = new List<string>();
        if (expect.Document is not { Key.Length: > 0, Source.Length: > 0, Fence: { IncarnationId.Length: > 0, OpenId.Length: > 0 } })
            reasons.Add("expect.document needs a key, a source and an open fence (incarnationId, openId, keyEpoch)");
        if (!DuctWriteState.WellFormedStore(expect.Store))
            reasons.Add($"expect.store is not a store fingerprint ({expect.Store ?? "null"})");
        if (expect.Targets is null) {
            reasons.Add("expect.targets is missing");
            return reasons;
        }
        foreach (var (target, index) in expect.Targets.Select((t, i) => (t, i)))
            if (target is null) reasons.Add($"expect.targets[{index}] is null");
            else if (target.UniqueId is not { Length: > 0 }) reasons.Add($"expect.targets[{index}] (element {target.Id}) has no uniqueId");
            else if (!DuctWriteState.WellFormed(target.State)) reasons.Add($"expect.targets[{index}] (element {target.Id}) has no measured state");
        return reasons;
    }

    private static string Opening(DuctDocumentExpect d) =>
        $"document {d.Key} (source {d.Source}, opening {d.Fence.IncarnationId}/{d.Fence.OpenId}/{d.Fence.KeyEpoch})";

    private static string EnumWire(DuctGuardCode code) =>
        typeof(DuctGuardCode).GetField(code.ToString())!.GetCustomAttributes(typeof(EnumMemberAttribute), false)
            .OfType<EnumMemberAttribute>().Single().Value!;
}
