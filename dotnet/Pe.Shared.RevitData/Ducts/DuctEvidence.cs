using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;

namespace Pe.Shared.RevitData.Ducts;

// The native duct write guard's contract. Every duct read carries its evidence: the opening and revision it read and
// one state per element it measured. A duct write sends back the evidence of every read its proposal decided from
// (`DuctWriteExpect`); before any transaction the native door measures each element it writes and refuses the whole
// write when one differs from what the proposal saw (a hand edit or another write in between). Native code decides no
// engineering rule here.

/// <summary>
///     The opening a read measured: SDK document key, basis source, open fence and change revision. A write whose
///     evidence names any other opening or revision is refused. Revision must be on the wire: 0 is a real revision, so
///     an omitted one would decode as a matching value (Required.Always makes the op decoder refuse it instead; Include
///     writes it even through a serializer that drops defaults, such as RevitDataJson).
/// </summary>
public sealed record DuctEvidenceOpening(
    string Key,
    string Source,
    DuctEvidenceFence Fence,
    [property: JsonProperty(Required = Required.Always, DefaultValueHandling = DefaultValueHandling.Include)] long Revision);

/// <summary>
///     The open fence a read measured (the SDK's <see cref="DocumentOpenFence" />, restated for this boundary alone).
///     KeyEpoch must be on the wire: 0 is a real epoch, so the op decoder refuses a fence without one.
/// </summary>
public sealed record DuctEvidenceFence(
    string IncarnationId,
    string OpenId,
    [property: JsonProperty(Required = Required.Always, DefaultValueHandling = DefaultValueHandling.Include)] int KeyEpoch);

/// <summary>
///     One measured element: State is a 16-hex digest of its canonical native reading (the element, its ports and its
///     type's values; a system's membership and base equipment), or <see cref="DuctEvidence.Unreadable" /> or
///     <see cref="DuctEvidence.Absent" />.
/// </summary>
public sealed record DuctEvidenceFact(long Element, string State);

/// <summary>One read's evidence. Opening is null when the SDK could not identify the document (any write citing it is refused).</summary>
public sealed record DuctEvidence(DuctEvidenceOpening? Opening, IReadOnlyList<DuctEvidenceFact> Facts) {
    /// <summary>The element could not be read; a write that depends on it is refused.</summary>
    public const string Unreadable = "unreadable";

    /// <summary>The id names nothing in the document.</summary>
    public const string Absent = "absent";

    /// <summary>A state from a canonical reading: the first 16 hex digits of its SHA-256.</summary>
    public static string StateOf(string canonical) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(canonical)), 0, 8).Replace("-", "").ToLowerInvariant();
    }
}

/// <summary>What a duct write expects to find: the evidence of every read its proposal decided from, unchanged.</summary>
public sealed record DuctWriteExpect(IReadOnlyList<DuctEvidence> Reads);

/// <summary>A connector key, `elementId:connectorIndex`.</summary>
public readonly record struct DuctEnd(long Element, int Connector) {
    public override string ToString() => $"{this.Element}:{this.Connector}";
}

/// <summary>The native guard's judgment. Pure, so the whole decision is portable-tested.</summary>
public static class DuctEvidenceJudge {
    /// <summary>
    ///     The refusal sentence, or null when every element the write touches reads now as the proposal saw it. A
    ///     designer who moves, resizes, reconnects or edits a target in Revit after the proposal was made gets a
    ///     refusal instead of a write priced from the old model.
    /// </summary>
    /// <param name="expect">The request's evidence (null refuses).</param>
    /// <param name="opening">The live opening, or null when the SDK cannot identify the document.</param>
    /// <param name="targets">Each element the write touches and its state measured now.</param>
    public static string? Refusal(DuctWriteExpect? expect, DuctEvidenceOpening? opening, IReadOnlyDictionary<long, string> targets) {
        if (expect?.Reads is not { Count: > 0 } reads || reads.Any(r => r is null))
            return Refused(["the write carries no evidence of the reads its proposal decided from"]);
        var findings = new List<string>();
        if (opening is null) findings.Add("the live document has no SDK identity; no opening can be matched");
        foreach (var o in reads.Select(r => r.Opening).Distinct()) {
            if (o is null) findings.Add("a read could not identify its document");
            else if (opening is not null && o != opening)
                findings.Add(o.Key != opening.Key ? $"a read names document {o.Key}, not {opening.Key}"
                    : o.Source != opening.Source ? $"a read names source {o.Source}, not {opening.Source}"
                    : o.Fence != opening.Fence ? "a read names another opening of this document"
                    : $"a read saw revision {o.Revision}; the model is at revision {opening.Revision}");
        }
        var seen = reads.SelectMany(r => r.Facts ?? []).ToLookup(f => f.Element, f => f.State);
        foreach (var target in targets.OrderBy(t => t.Key)) {
            var (id, state) = (target.Key, target.Value);
            var was = seen[id].Distinct().ToList();
            if (was.Count == 0) findings.Add($"element {id}: no read the proposal decided from measured it");
            else if (state == DuctEvidence.Unreadable || was.Contains(DuctEvidence.Unreadable))
                findings.Add($"element {id}: it could not be read, so it cannot be shown unchanged");
            else if (was.Any(w => w != state)) findings.Add($"element {id}: it changed since the proposal read it");
        }
        return findings.Count == 0 ? null : Refused(findings);
    }

    private static string Refused(IReadOnlyList<string> findings) =>
        "refused before any change: the model is not what this write's proposal read (" + string.Join("; ", findings.Take(12))
        + (findings.Count > 12 ? $"; and {findings.Count - 12} more" : "") + "). Read and plan again.";
}
