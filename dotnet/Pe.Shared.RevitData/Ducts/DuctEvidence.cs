using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;

namespace Pe.Shared.RevitData.Ducts;

// The native duct write guard's contract (raze MAP R4, wave/R4/decision.md). Every duct read carries one native evidence
// projection (`DuctEvidence`): the opening and revision it read, the provenance store's bytes, the authoritative search
// bounds, the scope it measured and one fact per measured subject, sealed by a canonical digest. A duct write sends back
// the evidence of every read its proposal decided from (`DuctWriteExpect`) and nothing else. Before any transaction the
// native door derives on its own, from the write itself and the live model, every subject the decision depends on
// (`DuctEvidenceScope.Capture`), measures each again, and refuses the whole write on anything missing, conflicting,
// stale, unreadable or truncated (`DuctEvidenceJudge`). Native code never decides an engineering rule here: what is
// acceptable and what it costs stay TypeScript's; this side only proves the decision saw the model the write meets.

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
///     KeyEpoch must be on the wire: 0 is a real epoch, and a digest over the decoded value cannot tell an omitted
///     epoch from an explicit 0, so the op decoder refuses a fence without one before the door runs.
/// </summary>
public sealed record DuctEvidenceFence(
    string IncarnationId,
    string OpenId,
    [property: JsonProperty(Required = Required.Always, DefaultValueHandling = DefaultValueHandling.Include)] int KeyEpoch);

/// <summary>
///     The authoritative search bounds, fixed natively (<see cref="DuctEvidence.Authoritative" />). EnvelopeIn is how far
///     around an open end a physically possible continuation or a spatial neighbour is searched; MaxElements bounds how
///     many elements one scope may measure before it is refused as incomplete.
/// </summary>
public sealed record DuctEvidenceBounds(double EnvelopeIn, int MaxElements);

/// <summary>
///     What one capture measured from. Origins expand every port (a fan unit whose static the decision prices);
///     Seeds follow the walk's own rule (two-port gear passes, terminals and multiport equipment end); Systems and
///     Cohorts (the instances sharing one family type) are measured as wholes. Walk follows physical connections and
///     measures each open end's neighbourhood; Continue also walks every element in that neighbourhood, recursively:
///     a fan decision may price a far side across a gap the model does not join, and the sheet offers a join at a
///     vacant end, a transition at a capped one, a tee at an occupied one and a tap at a duct body (fans/calc/heal.ts
///     proposeHeals), so no neighbour is only context.
/// </summary>
public sealed record DuctEvidenceRoots(
    IReadOnlyList<long> Origins,
    IReadOnlyList<long> Seeds,
    IReadOnlyList<long> Systems,
    IReadOnlyList<long> Cohorts,
    bool Walk,
    bool Continue) {
    public static readonly DuctEvidenceRoots None = new([], [], [], [], false, false);
}

/// <summary>
///     One measured subject and its state. Subjects are `element:&lt;id&gt;`, `port:&lt;id&gt;:&lt;connector&gt;`,
///     `flow:&lt;id&gt;:&lt;connector&gt;`, `near:&lt;id&gt;:&lt;connector&gt;` (an open end's neighbourhood),
///     `inline:&lt;duct id&gt;` (the floating parts inside a walked duct), `dest:&lt;id&gt;:&lt;slot&gt;` (every parameter
///     a named slot resolves to on the element and its type), `type:&lt;id&gt;`, `system:&lt;id&gt;` and
///     `cohort:&lt;type id&gt;`. State is a 16-hex digest of the subject's canonical native reading,
///     or one of <see cref="DuctEvidence.Withheld" />, <see cref="DuctEvidence.Unreadable" /> or
///     <see cref="DuctEvidence.Absent" />. Inside a reading an unset parameter and a zero are different values, and a
///     parameter the element does not carry is not listed.
/// </summary>
public sealed record DuctEvidenceFact(string Subject, string State);

/// <summary>
///     One read's evidence. Opening is null when the SDK could not identify the document (any write citing it is
///     refused). Omissions name everything the read could not measure; a write citing a read with any omission is
///     refused. Digest is <see cref="DuctEvidence.DigestOf" /> over every other field.
/// </summary>
public sealed record DuctEvidence(
    int Version,
    DuctEvidenceOpening? Opening,
    string Store,
    DuctEvidenceBounds Bounds,
    DuctEvidenceRoots Roots,
    IReadOnlyList<DuctEvidenceFact> Facts,
    IReadOnlyList<string> Omissions,
    string Digest) {
    public const int CurrentVersion = 1;

    /// <summary>Revit withholds this fact by policy: a connector's flow under network-based calculations (never read: see DuctSnapshots).</summary>
    public const string Withheld = "withheld";

    /// <summary>The read failed; the omission beside it says why.</summary>
    public const string Unreadable = "unreadable";

    /// <summary>The subject names nothing in the document.</summary>
    public const string Absent = "absent";

    /// <summary>
    ///     60 in reaches past the 60 in dangling search a heal decides from (HEAL_DANGLING_IN) and the default 36 in
    ///     candidate box plus the foot the health read adds; a read searching wider than this envelope is an omission.
    ///     5000 elements is above the largest walk measured on Chadds (1470, W0-A).
    /// </summary>
    public static readonly DuctEvidenceBounds Authoritative = new(60, 5000);

    /// <summary>Seals one read's measurement.</summary>
    public static DuctEvidence Seal(DuctEvidenceOpening? opening, string store, DuctEvidenceBounds bounds, DuctEvidenceRoots roots,
        IReadOnlyDictionary<string, string> facts, IEnumerable<string> omissions) {
        var sortedFacts = facts.OrderBy(kv => kv.Key, StringComparer.Ordinal).Select(kv => new DuctEvidenceFact(kv.Key, kv.Value)).ToList();
        var sortedOmissions = omissions.Distinct().OrderBy(o => o, StringComparer.Ordinal).ToList();
        var unsealed = new DuctEvidence(CurrentVersion, opening, store, bounds, roots, sortedFacts, sortedOmissions, "");
        return unsealed with { Digest = DigestOf(unsealed) };
    }

    /// <summary>
    ///     The canonical digest: lowercase SHA-256 over one line per field in a fixed order, facts and omissions sorted
    ///     ordinally, every text escaped. Two reads of an unchanged model give the same bytes; no clock enters.
    /// </summary>
    public static string DigestOf(DuctEvidence e) {
        var text = new StringBuilder();
        text.Append("duct-evidence\t").Append(e.Version.ToString(CultureInfo.InvariantCulture)).Append('\n');
        text.Append("opening\t");
        if (e.Opening is { } o)
            text.Append(Esc(o.Key)).Append('\t').Append(Esc(o.Source)).Append('\t').Append(Esc(o.Fence.IncarnationId)).Append('\t')
                .Append(Esc(o.Fence.OpenId)).Append('\t').Append(o.Fence.KeyEpoch.ToString(CultureInfo.InvariantCulture)).Append('\t')
                .Append(o.Revision.ToString(CultureInfo.InvariantCulture));
        else text.Append("none");
        text.Append('\n');
        text.Append("store\t").Append(Esc(e.Store)).Append('\n');
        text.Append("bounds\t").Append(e.Bounds.EnvelopeIn.ToString("R", CultureInfo.InvariantCulture)).Append('\t')
            .Append(e.Bounds.MaxElements.ToString(CultureInfo.InvariantCulture)).Append('\n');
        static string Ids(IEnumerable<long>? ids) => string.Join(",", (ids ?? []).Distinct().OrderBy(id => id).Select(id => id.ToString(CultureInfo.InvariantCulture)));
        text.Append("roots\t").Append(Ids(e.Roots.Origins)).Append('\t').Append(Ids(e.Roots.Seeds)).Append('\t').Append(Ids(e.Roots.Systems))
            .Append('\t').Append(Ids(e.Roots.Cohorts)).Append('\t').Append(e.Roots.Walk ? "walk" : "-").Append('\t')
            .Append(e.Roots.Continue ? "continue" : "-").Append('\n');
        foreach (var f in e.Facts.OrderBy(f => f.Subject, StringComparer.Ordinal))
            text.Append("fact\t").Append(Esc(f.Subject)).Append('\t').Append(Esc(f.State)).Append('\n');
        foreach (var omission in e.Omissions.OrderBy(o => o, StringComparer.Ordinal))
            text.Append("omission\t").Append(Esc(omission)).Append('\n');
        return Hex(text.ToString(), 32);
    }

    /// <summary>A fact state from a canonical reading: the first 16 hex digits of its SHA-256.</summary>
    public static string StateOf(string canonical) => Hex(canonical, 8);

    /// <summary>The store's fingerprint: "absent", or the first 12 hex digits of the SHA-256 of its raw bytes.</summary>
    public static string StoreOf(string? raw) => raw is null ? Absent : Hex(raw, 6);

    private static string Esc(string? s) =>
        (s ?? "").Replace("\\", "\\\\").Replace("\t", "\\t").Replace("\n", "\\n").Replace("\r", "\\r");

    private static string Hex(string text, int bytes) {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
        return BitConverter.ToString(hash, 0, bytes).Replace("-", "").ToLowerInvariant();
    }
}

/// <summary>
///     What a duct write expects to find: the evidence of every read its proposal decided from, unchanged. A write
///     door needs nothing else and accepts nothing in place of it.
/// </summary>
public sealed record DuctWriteExpect(IReadOnlyList<DuctEvidence> Reads);

/// <summary>A connector key, `elementId:connectorIndex`.</summary>
public readonly record struct DuctEnd(long Element, int Connector) {
    public override string ToString() => $"{this.Element.ToString(CultureInfo.InvariantCulture)}:{this.Connector.ToString(CultureInfo.InvariantCulture)}";
}

/// <summary>One native reading: a canonical text, or why Revit gave none.</summary>
public sealed record DuctReading(string? Text, string? Withheld = null, string? Unreadable = null) {
    public static DuctReading Value(string text) => new(text);
    public static DuctReading Withhold(string why) => new(null, Withheld: why);
    public static DuctReading Failed(string why) => new(null, Unreadable: why);
}

/// <summary>
///     One port as the scope needs it. Peers are the walkable elements it touches (null when they could not be read).
///     Vacant is Revit's positive "not connected" (the snapshot's one peer classifier, `MepConnectors.Classify`): only a
///     vacant port is an open end whose neighbourhood is searched. A port joined to nothing walkable (an unresolved or
///     excluded peer) is neither followed nor searched; its reading still binds what it touches. System is its MEPSystem.
/// </summary>
public sealed record DuctEvidencePort(int Index, DuctReading Reading, DuctReading Flow, IReadOnlyList<long>? Peers, long? System, bool Vacant);

/// <summary>
///     One element as the scope needs it: PassesThrough is the walk's own expansion rule; TypeId its family or curve
///     type; CohortTypeId the family type whose instances share its fan parameters (mechanical equipment only).
///     Destinations are the parameter slots of its category the read or write names, each with what it resolves to.
/// </summary>
public sealed record DuctEvidenceElement(long Id, bool PassesThrough, long? TypeId, long? CohortTypeId, DuctReading Reading,
    IReadOnlyList<DuctEvidencePort> Ports, IReadOnlyList<DuctEvidenceDestination>? Destinations = null);

/// <summary>
///     One parameter slot on one element: every parameter the slot name resolves to on the instance and its type, each
///     with owner, definition, name, spec, storage, writability and value. A write that targets another slot, or a slot
///     whose resolution changed, meets a subject its proposal never read.
/// </summary>
public sealed record DuctEvidenceDestination(string Slot, DuctReading Reading);

/// <summary>
///     One open end's neighbourhood inside the envelope: every walk-category element whose box meets it. Unreadable when
///     the search failed or overflowed.
/// </summary>
public sealed record DuctEvidenceNear(IReadOnlyList<long> Hits, string? Unreadable = null);

/// <summary>
///     The native model the scope walks (Revit's half: `Pe.Revit.Global.Lib.Mep.DuctEvidenceModel`). It reads; it
///     never decides which elements matter.
/// </summary>
public interface IDuctEvidenceModel {
    /// <summary>The element, or null when the id names nothing walkable in the document.</summary>
    DuctEvidenceElement? Element(long id);

    /// <summary>Every open end's neighbourhood within <paramref name="envelopeIn" />, in one pass.</summary>
    IReadOnlyDictionary<DuctEnd, DuctEvidenceNear> Near(IReadOnlyCollection<DuctEnd> ends, double envelopeIn);

    /// <summary>
    ///     For each walked duct, the floating two-port parts sitting inside it, which no connector reaches (null when its
    ///     membership could not be read). Walked elements that are not ducts are not listed.
    /// </summary>
    IReadOnlyDictionary<long, IReadOnlyList<long>?> Inline(IReadOnlyCollection<long> walked);

    /// <summary>What <paramref name="slot" /> resolves to on the element, or null when the id names nothing.</summary>
    DuctReading? Destination(long id, string slot);

    /// <summary>The system's reading (membership, base equipment, connectivity, sections), or null when it is not a system.</summary>
    DuctReading? System(long id);

    /// <summary>The type's reading (its parameters and, on a duct type, its routing preferences), or null when absent.</summary>
    DuctReading? Type(long id);

    /// <summary>The instances of one family type, sorted, or null when they could not be listed.</summary>
    IReadOnlyList<long>? Cohort(long typeId);
}

/// <summary>A scope's live measurement: every subject's state and what could not be measured.</summary>
public sealed record DuctEvidenceCapture(IReadOnlyDictionary<string, string> Facts, IReadOnlyList<string> Omissions);

/// <summary>The scope walk, shared by every read and every write door so they can never measure different things.</summary>
public static class DuctEvidenceScope {
    /// <summary>
    ///     Measures everything reachable from <paramref name="roots" /> under <paramref name="bounds" />: physical
    ///     connections by the walk's rule, each open end's neighbourhood and every element in it, each walked duct's
    ///     floating inline parts (and that membership itself, so a part that leaves is seen), with
    ///     <see cref="DuctEvidenceRoots.Continue" /> every neighbour walked again (visited once), and the systems, types
    ///     and cohorts those elements belong to. Work stops at
    ///     <see cref="DuctEvidenceBounds.MaxElements" /> with an omission, never silently.
    /// </summary>
    public static DuctEvidenceCapture Capture(IDuctEvidenceModel model, DuctEvidenceRoots roots, DuctEvidenceBounds bounds) {
        var facts = new SortedDictionary<string, string>(StringComparer.Ordinal);
        var omissions = new SortedSet<string>(StringComparer.Ordinal);
        var measured = new Dictionary<long, DuctEvidenceElement?>();
        var walked = new HashSet<long>();
        var expanded = new HashSet<long>();
        var queue = new Queue<(long Id, bool Expand)>();
        var openEnds = new List<DuctEnd>();
        var searched = new HashSet<DuctEnd>();
        var context = new SortedSet<long>();
        var systems = new SortedSet<long>(roots.Systems ?? []);
        var types = new SortedSet<long>();
        var cohorts = new SortedSet<long>(roots.Cohorts ?? []);
        var truncated = false;

        void Fact(string subject, DuctReading reading) {
            if (reading.Text is { } text) facts[subject] = DuctEvidence.StateOf(text);
            else if (reading.Withheld is not null) facts[subject] = DuctEvidence.Withheld;
            else {
                facts[subject] = DuctEvidence.Unreadable;
                omissions.Add($"{subject}: {reading.Unreadable ?? "unreadable"}");
            }
        }

        // One element's own subjects, once: its reading, each port and its flow, its type, systems and cohort.
        DuctEvidenceElement? Measure(long id) {
            if (measured.TryGetValue(id, out var known)) return known;
            if (measured.Count >= bounds.MaxElements) {
                if (!truncated) omissions.Add($"scope: more than {bounds.MaxElements} elements; the measurement stopped and is incomplete");
                truncated = true;
                return null;
            }
            var e = model.Element(id);
            measured[id] = e;
            if (e is null) {
                facts[$"element:{id}"] = DuctEvidence.Absent;
                return null;
            }
            Fact($"element:{id}", e.Reading);
            if (e.TypeId is { } type) types.Add(type);
            if (e.CohortTypeId is { } cohort) cohorts.Add(cohort);
            foreach (var d in e.Destinations ?? []) Fact($"dest:{id}:{d.Slot}", d.Reading);
            foreach (var p in e.Ports) {
                Fact($"port:{id}:{p.Index}", p.Reading);
                Fact($"flow:{id}:{p.Index}", p.Flow);
                if (p.System is { } system) systems.Add(system);
                // A walk omission, not a reading's: the read's reach is unknown, so it refuses whatever the door needs.
                if (p.Peers is null) omissions.Add($"walk: the elements connected to port:{id}:{p.Index} could not be read");
            }
            return e;
        }

        foreach (var id in roots.Origins ?? []) queue.Enqueue((id, true));
        foreach (var id in roots.Seeds ?? []) queue.Enqueue((id, false));
        while (queue.Count > 0 && !truncated) {
            while (queue.Count > 0 && !truncated) {
                var (id, expand) = queue.Dequeue();
                if (Measure(id) is not { } e || !roots.Walk) continue;
                walked.Add(id);
                // Each open end is searched once; each element's connections are followed once, when the rule or its
                // being an origin lets them through.
                foreach (var p in e.Ports)
                    if (p.Vacant && searched.Add(new DuctEnd(id, p.Index))) openEnds.Add(new DuctEnd(id, p.Index));
                if (!(expand || e.PassesThrough) || !expanded.Add(id)) continue;
                foreach (var peer in e.Ports.SelectMany(p => p.Peers ?? []))
                    if (!walked.Contains(peer)) queue.Enqueue((peer, false));
            }
            if (!roots.Walk || truncated) break;
            // A floating damper or fitting inside a walked duct touches nothing, yet it is on the path; once moved out it
            // is on no walk at all, so the duct's membership is itself a fact.
            foreach (var membership in model.Inline(walked.ToList())) {
                var (duct, parts) = (membership.Key, membership.Value);
                if (parts is null) {
                    Fact($"inline:{duct}", DuctReading.Failed("the floating parts inside it could not be read"));
                    continue;
                }
                var sorted = parts.Distinct().OrderBy(x => x).ToList();
                Fact($"inline:{duct}", DuctReading.Value(string.Join(",", sorted.Select(x => x.ToString(CultureInfo.InvariantCulture)))));
                foreach (var part in sorted)
                    if (!walked.Contains(part)) queue.Enqueue((part, false));
            }
            if (openEnds.Count == 0) continue;
            var near = model.Near(openEnds, bounds.EnvelopeIn);
            foreach (var end in openEnds) {
                var subject = $"near:{end}";
                if (!near.TryGetValue(end, out var n) || n.Unreadable is not null) {
                    Fact(subject, DuctReading.Failed(n?.Unreadable ?? "the neighbourhood was not searched"));
                    continue;
                }
                var hits = n.Hits.Where(h => h != end.Element).Distinct().OrderBy(h => h).ToList();
                Fact(subject, DuctReading.Value(string.Join(",", hits.Select(h => h.ToString(CultureInfo.InvariantCulture)))));
                foreach (var hit in hits) context.Add(hit);
                // Every neighbour, vacant or not: an occupied tee, a capped transition and a body tap price as much as a
                // join. The 5000 element bound turns a runaway closure into a refusal, never a silent cut.
                if (roots.Continue)
                    foreach (var next in hits)
                        if (!walked.Contains(next)) queue.Enqueue((next, false));
            }
            openEnds.Clear();
        }
        // Spatial context: every neighbour's own subjects, so a neighbour that moves, resizes or is joined is seen.
        foreach (var id in context)
            if (!truncated) Measure(id);
        foreach (var id in systems) {
            var reading = model.System(id);
            if (reading is null) facts[$"system:{id}"] = DuctEvidence.Absent;
            else Fact($"system:{id}", reading);
        }
        foreach (var id in types) {
            var reading = model.Type(id);
            if (reading is null) facts[$"type:{id}"] = DuctEvidence.Absent;
            else Fact($"type:{id}", reading);
        }
        foreach (var id in cohorts) {
            var members = model.Cohort(id);
            Fact($"cohort:{id}", members is null
                ? DuctReading.Failed("the type's instances could not be listed")
                : DuctReading.Value(string.Join(",", members.Select(m => m.ToString(CultureInfo.InvariantCulture)))));
        }
        return new DuctEvidenceCapture(facts, omissions.ToList());
    }

    /// <summary>Measures exactly the named subjects (a fan assignment's own short list), with the same readings.</summary>
    public static DuctEvidenceCapture Subjects(IDuctEvidenceModel model, IEnumerable<string> subjects) {
        var facts = new SortedDictionary<string, string>(StringComparer.Ordinal);
        var omissions = new SortedSet<string>(StringComparer.Ordinal);
        var elements = new Dictionary<long, DuctEvidenceElement?>();
        void Fact(string subject, DuctReading? reading) {
            if (reading is null) facts[subject] = DuctEvidence.Absent;
            else if (reading.Text is { } text) facts[subject] = DuctEvidence.StateOf(text);
            else if (reading.Withheld is not null) facts[subject] = DuctEvidence.Withheld;
            else {
                facts[subject] = DuctEvidence.Unreadable;
                omissions.Add($"{subject}: {reading.Unreadable ?? "unreadable"}");
            }
        }
        DuctEvidenceElement? Element(long id) => elements.TryGetValue(id, out var e) ? e : elements[id] = model.Element(id);
        foreach (var subject in subjects.Distinct()) {
            var parts = subject.Split(':');
            long Id(int k) => long.Parse(parts[k], CultureInfo.InvariantCulture);
            switch (parts[0]) {
                case "element":
                    Fact(subject, Element(Id(1))?.Reading);
                    break;
                case "port" or "flow":
                    var port = Element(Id(1))?.Ports.FirstOrDefault(p => p.Index == int.Parse(parts[2], CultureInfo.InvariantCulture));
                    Fact(subject, parts[0] == "port" ? port?.Reading : port?.Flow);
                    break;
                case "system":
                    Fact(subject, model.System(Id(1)));
                    break;
                case "dest":
                    // A slot name may itself hold a colon (`revit:Flow`): the slot is everything after the id.
                    var dest = subject.Split([':'], 3);
                    Fact(subject, dest.Length == 3 ? model.Destination(long.Parse(dest[1], CultureInfo.InvariantCulture), dest[2]) : null);
                    break;
                case "type":
                    Fact(subject, model.Type(Id(1)));
                    break;
                default:
                    throw new ArgumentException($"'{subject}' is not a subject a write door names directly.");
            }
        }
        return new DuctEvidenceCapture(facts, omissions.ToList());
    }
}

/// <summary>
///     Why the native guard refused, one code per kind of finding. Every code refuses the whole write before any
///     transaction opens.
/// </summary>
public static class DuctGuardCodes {
    /// <summary>The request carries no evidence: nothing says what the proposal read.</summary>
    public const string ExpectMissing = "expect-missing";
    /// <summary>A read's evidence is malformed (empty fields, null entries, an unknown version or state).</summary>
    public const string EvidenceMalformed = "evidence-malformed";
    /// <summary>A read's evidence no longer matches its own digest: truncated or altered after the read.</summary>
    public const string EvidenceAltered = "evidence-altered";
    /// <summary>A read the proposal decided from could not measure everything (its omissions are named).</summary>
    public const string EvidenceIncomplete = "evidence-incomplete";
    /// <summary>Two reads disagree about one subject, or name different openings, revisions or stores.</summary>
    public const string EvidenceConflict = "evidence-conflict";
    /// <summary>The live document has no SDK identity, so no opening can be matched.</summary>
    public const string DocumentUnavailable = "document-unavailable";
    /// <summary>The evidence names another document, opening, source or revision than the live one.</summary>
    public const string DocumentChanged = "document-changed";
    /// <summary>The evidence was searched under other bounds than the authoritative ones.</summary>
    public const string BoundsMismatch = "bounds-mismatch";
    /// <summary>The provenance store's bytes differ from the ones the proposal read.</summary>
    public const string StoreStale = "store-stale";
    /// <summary>The door could not measure everything its decision depends on (unreadable, truncated or overflowing).</summary>
    public const string ScopeIncomplete = "scope-incomplete";
    /// <summary>A subject the write depends on is in none of the proposal's reads.</summary>
    public const string ScopeUncovered = "scope-uncovered";
    /// <summary>The proposal's reading of a subject the write depends on was withheld or unreadable.</summary>
    public const string EvidenceUnusable = "evidence-unusable";
    /// <summary>The subject's live state differs from the proposal's: a hand edit or another write.</summary>
    public const string EvidenceStale = "evidence-stale";
}

/// <summary>One guard finding: its code, the subject (or field) and the sentence a person reads.</summary>
public sealed record DuctGuardFinding(string Code, string Subject, string Detail) {
    public override string ToString() => $"[{this.Code}] {this.Subject}: {this.Detail}";
}

/// <summary>The native guard's judgment. Pure, so the whole decision is portable-tested.</summary>
public static class DuctEvidenceJudge {
    /// <param name="expect">The request's evidence (null refuses).</param>
    /// <param name="opening">The live opening, or null when the SDK cannot identify the document.</param>
    /// <param name="store">The live store fingerprint (<see cref="DuctEvidence.StoreOf" />).</param>
    /// <param name="live">The door's own scope, measured now.</param>
    /// <param name="measuredOnly">Subjects whose decision needs a measured value: withheld or unreadable refuses.</param>
    public static IReadOnlyList<DuctGuardFinding> Judge(
        DuctWriteExpect? expect,
        DuctEvidenceOpening? opening,
        string store,
        DuctEvidenceCapture live,
        IEnumerable<string>? measuredOnly = null) {
        var findings = new List<DuctGuardFinding>();
        void Add(string code, string subject, string detail) => findings.Add(new DuctGuardFinding(code, subject, detail));
        if (expect?.Reads is not { Count: > 0 } reads) {
            Add(DuctGuardCodes.ExpectMissing, "expect", "the write carries no evidence of the reads its proposal decided from");
            return findings;
        }
        var wellFormed = new List<DuctEvidence>();
        for (var k = 0; k < reads.Count; k++) {
            var r = reads[k];
            var at = $"expect.reads[{k}]";
            if (Malformed(r) is { } why) {
                Add(DuctGuardCodes.EvidenceMalformed, at, why);
                continue;
            }
            if (!string.Equals(DuctEvidence.DigestOf(r), r.Digest, StringComparison.Ordinal)) {
                Add(DuctGuardCodes.EvidenceAltered, at, "the evidence does not match its digest; it was truncated or changed after the read");
                continue;
            }
            // A reading the read could not take is judged where the door needs it (evidence-unusable below); an
            // unreadable reading of a subject this write does not depend on, such as a port of another class on an
            // assignment's unit, cannot block it. Every other omission (truncation, an unread walk) refuses.
            var unreadable = r.Facts.Where(f => f?.State == DuctEvidence.Unreadable).Select(f => f.Subject + ": ").ToList();
            foreach (var omission in r.Omissions.Where(o => !unreadable.Any(u => o.StartsWith(u, StringComparison.Ordinal))))
                Add(DuctGuardCodes.EvidenceIncomplete, at, omission);
            if (r.Opening is null) Add(DuctGuardCodes.DocumentUnavailable, at, "the read could not identify its document");
            if (r.Bounds != DuctEvidence.Authoritative)
                Add(DuctGuardCodes.BoundsMismatch, at,
                    $"searched {r.Bounds.EnvelopeIn} in and {r.Bounds.MaxElements} elements; the guard measures {DuctEvidence.Authoritative.EnvelopeIn} in and {DuctEvidence.Authoritative.MaxElements}");
            wellFormed.Add(r);
        }
        if (opening is null) Add(DuctGuardCodes.DocumentUnavailable, "document", "the live document has no SDK identity; no opening can be matched");
        foreach (var r in wellFormed.Where(r => r.Opening is not null && opening is not null && r.Opening != opening)) {
            var o = r.Opening!;
            var what = o.Key != opening!.Key ? $"document {o.Key}, not {opening.Key}"
                : o.Source != opening.Source ? $"source {o.Source}, not {opening.Source}"
                : o.Fence != opening.Fence ? "another opening of this document"
                : $"revision {o.Revision}; the model is at revision {opening.Revision}";
            Add(DuctGuardCodes.DocumentChanged, "document", $"a read names {what}");
        }
        foreach (var r in wellFormed.Where(r => !string.Equals(r.Store, store, StringComparison.Ordinal)))
            Add(DuctGuardCodes.StoreStale, "store", $"a read saw store {r.Store}; the model holds {store}");
        var expected = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var f in wellFormed.SelectMany(r => r.Facts)) {
            if (!expected.TryGetValue(f.Subject, out var seen)) expected[f.Subject] = f.State;
            else if (!string.Equals(seen, f.State, StringComparison.Ordinal))
                Add(DuctGuardCodes.EvidenceConflict, f.Subject, $"the proposal's reads disagree ({seen} and {f.State}): the model changed between them");
        }
        foreach (var omission in live.Omissions) Add(DuctGuardCodes.ScopeIncomplete, "scope", omission);
        foreach (var fact in live.Facts.OrderBy(kv => kv.Key, StringComparer.Ordinal)) {
            var (subject, state) = (fact.Key, fact.Value);
            if (!expected.TryGetValue(subject, out var was)) {
                Add(DuctGuardCodes.ScopeUncovered, subject, "the write depends on it and no read the proposal decided from measured it");
                continue;
            }
            if (was is DuctEvidence.Unreadable) {
                Add(DuctGuardCodes.EvidenceUnusable, subject, "the proposal's read of it failed, so it cannot support the decision");
                continue;
            }
            if (!string.Equals(was, state, StringComparison.Ordinal))
                Add(DuctGuardCodes.EvidenceStale, subject, $"the proposal read {was}; the model now reads {state}");
        }
        // Only the live model's own measurement counts: a subject the door did not measure now is unusable, whatever
        // the proposal's reads say about it.
        foreach (var subject in (measuredOnly ?? []).Distinct().OrderBy(s => s, StringComparer.Ordinal)) {
            var state = live.Facts.TryGetValue(subject, out var s) ? s : null;
            if (state is DuctEvidence.Withheld or DuctEvidence.Unreadable or DuctEvidence.Absent or null)
                Add(DuctGuardCodes.EvidenceUnusable, subject, $"the decision needs a measured value and the model gives {state ?? "none measured now"}");
        }
        return findings;
    }

    /// <summary>The refusal sentence, or null when nothing was found.</summary>
    public static string? Refusal(IReadOnlyList<DuctGuardFinding> findings) =>
        findings.Count == 0
            ? null
            : "refused before any change: the model is not what this write's proposal read (" + string.Join("; ", findings.Take(12))
              + (findings.Count > 12 ? $"; and {findings.Count - 12} more" : "") + "). Read and plan again.";

    private static string? Malformed(DuctEvidence? r) {
        if (r is null) return "the entry is null";
        if (r.Version != DuctEvidence.CurrentVersion) return $"version {r.Version} is not {DuctEvidence.CurrentVersion}";
        if (r.Store is null || r.Bounds is null || r.Roots is null || r.Facts is null || r.Omissions is null || r.Digest is null)
            return "a field is missing";
        if (r.Opening is { } o && (string.IsNullOrEmpty(o.Key) || string.IsNullOrEmpty(o.Source) || o.Fence is null
                                   || string.IsNullOrEmpty(o.Fence.IncarnationId) || string.IsNullOrEmpty(o.Fence.OpenId) || o.Fence.KeyEpoch < 0))
            return "the opening is incomplete";
        if (!WellFormedStore(r.Store)) return $"store '{r.Store}' is not a store fingerprint";
        if (r.Facts.Any(f => f is null || string.IsNullOrEmpty(f.Subject) || !WellFormedState(f.State))) return "a fact is null or carries no measured state";
        if (r.Omissions.Any(o => o is null)) return "an omission is null";
        return r.Digest.Length == 64 && r.Digest.All(Hex) ? null : "the digest is not a SHA-256";
    }

    private static bool WellFormedState(string? state) =>
        state is DuctEvidence.Withheld or DuctEvidence.Unreadable or DuctEvidence.Absent || state is { Length: 16 } && state.All(Hex);

    private static bool WellFormedStore(string? store) => store is DuctEvidence.Absent || store is { Length: 12 } && store.All(Hex);

    private static bool Hex(char c) => c is >= '0' and <= '9' or >= 'a' and <= 'f';
}
