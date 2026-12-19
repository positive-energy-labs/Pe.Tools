using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData.Ducts;

// The native write guard's contract (raze MAP R4, Rule contract 2-3). A duct write states what the model looked like
// when its proposal was decided: the document it was read from, the provenance store's bytes and the measured state of
// every element it read. The native door measures the same things again before any transaction and refuses the whole
// write on any difference. It never decides an engineering rule; it only compares.

/// <summary>
///     What a duct write expects to find. Document is the read's document identity. Store is
///     <see cref="DuctWriteState.Store" /> of the `_PE_DuctLosses` bytes the proposal read. Targets are every element the
///     proposal read, each with the <c>State</c> the snapshot measured; the native door requires the ones it derives
///     from the request (<see cref="DuctWriteGuard.Judge" />) and checks every one it is given.
/// </summary>
public sealed record DuctWriteExpect(DuctDocumentExpect Document, string Store, IReadOnlyList<DuctTargetExpect> Targets);

/// <summary>The SDK document key and basis source a proposal read; the opening and revision stay the dispatcher's check.</summary>
public sealed record DuctDocumentExpect(string Key, string Source);

/// <summary>One element the proposal read: its id, UniqueId and the snapshot's measured <c>State</c>.</summary>
public sealed record DuctTargetExpect(long Id, string UniqueId, string State);

[JsonConverter(typeof(StringEnumConverter))]
public enum DuctGuardCode {
    /// <summary>The request carries no expectation: nothing says what the proposal saw.</summary>
    [EnumMember(Value = "expect-missing")] ExpectMissing,
    /// <summary>The write is aimed at a different document, or a model saved as another source.</summary>
    [EnumMember(Value = "document-mismatch")] DocumentMismatch,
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
///     The measured state of one element as a short fingerprint in four parts, `place.ports.loss.values`, each the
///     first 12 hex digits of a SHA-256. Place is the type, location and flips; ports the HVAC connectors (origin,
///     frame, size, what each touches); loss the loss method entity and a terminal's assigned drop; values every
///     editable instance and type parameter, which holds every before-value a duct write overwrites, shared type
///     values included. Revit measures it (`DuctSnapshots.TargetState`); this type only composes and compares.
/// </summary>
public static class DuctWriteState {
    public const string Absent = "absent";

    public static readonly IReadOnlyList<string> Parts = ["location or type", "connectors", "loss method", "parameter values"];

    public static string Compose(string place, string ports, string loss, string values) =>
        $"{Hash(place)}.{Hash(ports)}.{Hash(loss)}.{Hash(values)}";

    /// <summary>The store's fingerprint: <see cref="Absent" /> when the model has no record, else a hash of its raw bytes.</summary>
    public static string Store(string? raw) => raw is null ? Absent : Hash(raw);

    /// <summary>Which parts of a state moved; every part when either side is malformed.</summary>
    public static IReadOnlyList<string> Changed(string expected, string live) {
        var (was, now) = (expected.Split('.'), live.Split('.'));
        return was.Length != Parts.Count || now.Length != Parts.Count
            ? Parts
            : Parts.Where((_, i) => !string.Equals(was[i], now[i], StringComparison.Ordinal)).ToList();
    }

    private static string Hash(string canonical) {
        using var sha = SHA256.Create();
        var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(canonical));
        return string.Concat(bytes.Take(6).Select(b => b.ToString("x2")));
    }
}

/// <summary>
///     The one place a duct write's expectation is judged (pure, so it is proven without Revit). Order: the expectation
///     exists, the document matches, the store matches, no element is listed twice, every required element is listed,
///     and every listed element still exists under its UniqueId with the same state. Every finding is returned, so a
///     refusal names everything that moved, not only the first.
/// </summary>
public static class DuctWriteGuard {
    /// <param name="expect">The request's expectation; null refuses.</param>
    /// <param name="document">The live document's key and source.</param>
    /// <param name="store">The live store fingerprint (<see cref="DuctWriteState.Store" />).</param>
    /// <param name="required">Ids the write derives from its own request: written elements and decision inputs.</param>
    /// <param name="live">The live element: its UniqueId and measured state, or null when the id resolves to nothing.</param>
    public static IReadOnlyList<DuctGuardFinding> Judge(
        DuctWriteExpect? expect,
        DuctDocumentExpect document,
        string store,
        IReadOnlyCollection<long> required,
        Func<long, (string UniqueId, string State)?> live
    ) {
        if (expect is null)
            return [new(DuctGuardCode.ExpectMissing, null,
                "the request states no expectation of the model (expect); read ducts.snapshot and send its document, store and element states")];
        var findings = new List<DuctGuardFinding>();
        if (!string.Equals(expect.Document?.Key, document.Key, StringComparison.Ordinal)
            || !string.Equals(expect.Document?.Source, document.Source, StringComparison.Ordinal))
            findings.Add(new(DuctGuardCode.DocumentMismatch, null,
                $"the proposal read document {expect.Document?.Key ?? "none"} (source {expect.Document?.Source ?? "none"}); this is {document.Key} (source {document.Source})"));
        if (!string.Equals(expect.Store, store, StringComparison.Ordinal))
            findings.Add(new(DuctGuardCode.StoreStale, null,
                $"the duct loss store changed since the proposal read it (expected {expect.Store}, now {store})"));

        var targets = expect.Targets ?? [];
        findings.AddRange(targets.GroupBy(t => t.Id).Where(g => g.Count() > 1).OrderBy(g => g.Key)
            .Select(g => new DuctGuardFinding(DuctGuardCode.TargetDuplicate, g.Key, $"element {g.Key} is listed {g.Count()} times")));
        var listed = new HashSet<long>(targets.Select(t => t.Id));
        findings.AddRange(required.Distinct().Where(id => !listed.Contains(id)).OrderBy(id => id)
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

    private static string EnumWire(DuctGuardCode code) =>
        typeof(DuctGuardCode).GetField(code.ToString())!.GetCustomAttributes(typeof(EnumMemberAttribute), false)
            .OfType<EnumMemberAttribute>().Single().Value!;
}
