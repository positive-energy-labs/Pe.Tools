using System.ComponentModel;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;

namespace Pe.Shared.RevitData.Ducts;


[Description(
    "The opening a read measured: SDK document key, basis source, open fence and change revision. A write whose\n" +
    "evidence names any other opening or revision is refused. Revision must be on the wire: 0 is a real revision, so\n" +
    "an omitted one would decode as a matching value (Required.Always makes the op decoder refuse it instead; Include\n" +
    "writes it even through a serializer that drops defaults, such as RevitDataJson).\n            ")]
public sealed record DuctEvidenceOpening(
    string Key,
    string Source,
    DuctEvidenceFence Fence,
    [property: JsonProperty(Required = Required.Always, DefaultValueHandling = DefaultValueHandling.Include)] long Revision);

[Description(
    "The open fence a read measured (the SDK's DocumentOpenFence, restated for this boundary alone).\n" +
    "KeyEpoch must be on the wire: 0 is a real epoch, so the op decoder refuses a fence without one.\n            ")]
public sealed record DuctEvidenceFence(
    string IncarnationId,
    string OpenId,
    [property: JsonProperty(Required = Required.Always, DefaultValueHandling = DefaultValueHandling.Include)] int KeyEpoch);

[Description(
    "One measured element: State is a 16-hex digest of its canonical native reading (the element, its ports and its\n" +
    "type's values; a system's membership and base equipment), or Unreadable or\nAbsent.\n            ")]
public sealed record DuctEvidenceFact(long Element, string State);

[Description("One read's evidence. Opening is null when the SDK could not identify the document (any write citing it is refused).")]
public sealed record DuctEvidence(DuctEvidenceOpening? Opening, IReadOnlyList<DuctEvidenceFact> Facts) {
    public const string Unreadable = "unreadable";

    public const string Absent = "absent";

    public static string StateOf(string canonical) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(canonical)), 0, 8).Replace("-", "").ToLowerInvariant();
    }
}

[Description("What a duct write expects to find: the evidence of every read its proposal decided from, unchanged.")]
public sealed record DuctWriteExpect(IReadOnlyList<DuctEvidence> Reads);

public readonly record struct DuctEnd(long Element, int Connector) {
    public override string ToString() => $"{this.Element}:{this.Connector}";
}

public static class DuctEvidenceJudge {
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
