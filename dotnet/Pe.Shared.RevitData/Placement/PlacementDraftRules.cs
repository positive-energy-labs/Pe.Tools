namespace Pe.Shared.RevitData.Placement;

/// <summary>
///     The native identity of one Placement draft as it stands now: its solve generation and a digest of its content
///     (<see cref="PlacementDraftDigest.Content" />: the record's identity binding plus every member's live geometry).
///     A rehearsal of "convert the current draft" records the identity it converted; a build citing that rehearsal is
///     pinned to it (<see cref="PlacementBuildRequest.ExpectedGeneration" />, <see cref="PlacementBuildRequest.ExpectedDraftDigest" />).
/// </summary>
public sealed record PlacementDraftIdentity(string Generation, string Digest);

/// <summary>One recorded member: its identity fingerprint (size, system, mark) and its location geometry (curve end
/// points or insertion point), as conversion left it or as it stands now.</summary>
public sealed record PlacementMemberState(PlacementDraftMemberFingerprint Fingerprint, IReadOnlyList<double> Geometry);

/// <summary>
///     What a replacing call (Solve, automatic conversion with an intent, a verbs draft) read about the recorded draft
///     before it deletes anything: whether it is a converted increment, whether the record's identity digest still
///     holds, the members conversion recorded (null when it recorded none) and those still present, and the joint graph
///     conversion recorded (null when none) beside every joint the present members hold now, foreign ones included.
/// </summary>
public sealed record PlacementDraftSnapshot(
    bool Converted,
    bool IdentityIntact,
    IReadOnlyList<string> Owned,
    IReadOnlyList<PlacementMemberState>? Recorded,
    IReadOnlyList<PlacementMemberState> Present,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints
);

/// <summary>A replacing call either may delete the recorded draft, or refuses and deletes nothing.</summary>
public abstract record PlacementReplaceDecision {
    private PlacementReplaceDecision() { }

    public sealed record Replace : PlacementReplaceDecision;

    /// <summary><paramref name="Edited" /> names every recorded member found changed since conversion.</summary>
    public sealed record Refused(PlacementFailureKind Kind, string Reason, IReadOnlyList<string> Edited) : PlacementReplaceDecision;
}

/// <summary>The pure decisions over a recorded draft: may a new draft replace it, and is it the draft a request pins.</summary>
public static class PlacementDraftRules {
    private const double Tolerance = 1e-6;
    private const string Untouched = " Nothing was deleted: the increment and every edit stand. Keep the edits by hand, or call Cleanup() to discard the whole increment, edits included, before solving again.";

    /// <summary>The same location to 1e-6 ft: what Keep and a replacing call compare a member's geometry by.</summary>
    public static bool SameGeometry(IReadOnlyList<double> a, IReadOnlyList<double> b) =>
        a.Count == b.Count && a.Zip(b, (x, y) => Math.Abs(x - y) <= Tolerance).All(same => same);

    /// <summary>
    ///     May a replacing call delete the recorded draft? A placeholder draft, draggable by design, always; a converted,
    ///     unkept increment only exactly as conversion left it (Settled Decision #1: success stays replaceable until Keep).
    ///     Any recorded member deleted, moved, resized, re-marked, re-commented, re-typed, changed system, disconnected or
    ///     newly connected refuses
    ///     <see cref="PlacementFailureKind.DraftEdited" /> naming it; an increment whose identity drifted elsewhere or that
    ///     recorded nothing to compare against cannot be proven unchanged and refuses <see cref="PlacementFailureKind.StaleDraft" />.
    /// </summary>
    public static PlacementReplaceDecision MayReplace(PlacementDraftSnapshot snapshot) {
        if (!snapshot.Converted) return new PlacementReplaceDecision.Replace();
        var edits = new SortedDictionary<string, List<string>>(StringComparer.Ordinal);
        void Note(string member, string what) {
            if (!edits.TryGetValue(member, out var list)) edits[member] = list = [];
            if (!list.Contains(what)) list.Add(what);
        }
        var present = snapshot.Present.ToDictionary(m => m.Fingerprint.UniqueId, StringComparer.Ordinal);
        foreach (var gone in snapshot.Owned.Where(uid => !present.ContainsKey(uid))) Note(gone, "deleted");
        if (snapshot.Recorded is { } recorded) {
            foreach (var was in recorded) {
                if (!present.TryGetValue(was.Fingerprint.UniqueId, out var now)) continue;
                foreach (var change in Changes(was.Fingerprint, now.Fingerprint)) Note(now.Fingerprint.UniqueId, change);
                if (!SameGeometry(was.Geometry, now.Geometry)) Note(now.Fingerprint.UniqueId, "moved");
            }
        }
        if (snapshot.RecordedJoints is { } joints) {
            var owned = new HashSet<string>(snapshot.Owned, StringComparer.Ordinal);
            var before = new HashSet<PlacementJoint>(joints);
            var after = new HashSet<PlacementJoint>(snapshot.PresentJoints);
            foreach (var j in before.Where(j => !after.Contains(j))) {
                if (owned.Contains(j.A)) Note(j.A, $"disconnected from {j.B}");
                if (owned.Contains(j.B)) Note(j.B, $"disconnected from {j.A}");
            }
            foreach (var j in after.Where(j => !before.Contains(j))) {
                if (owned.Contains(j.A)) Note(j.A, $"connected to {j.B}");
                if (owned.Contains(j.B)) Note(j.B, $"connected to {j.A}");
            }
        }
        if (edits.Count > 0)
            return new PlacementReplaceDecision.Refused(PlacementFailureKind.DraftEdited,
                "REPLACE refused: the converted, unkept increment was edited since conversion (" +
                string.Join("; ", edits.Select(e => $"{e.Key}: {string.Join(", ", e.Value)}")) + ")." + Untouched,
                edits.Keys.ToList());
        if (snapshot.Recorded is null || snapshot.RecordedJoints is null)
            return Stale("conversion recorded no member or joint evidence to prove it unchanged");
        return snapshot.IdentityIntact
            ? new PlacementReplaceDecision.Replace()
            : Stale("its recorded identity (document, level, system or target terminals) no longer holds");
    }

    /// <summary>
    ///     Null when <paramref name="live" /> is the draft <paramref name="request" /> pins, else why it is not. The pin
    ///     binds every action, with or without an intent: a request naming a generation never replaces or converts
    ///     another draft, and one naming a content digest (a build citing a rehearsal) never converts other content.
    ///     Keep acts on the converted increment, whose content is no longer the placeholders a rehearsal recorded, so its
    ///     content pin binds the lineage instead: <paramref name="convertedFrom" />, the placeholder content digest
    ///     conversion recorded on the increment. An increment that recorded none cannot prove which draft it came from
    ///     and refuses (preland-astra-01 #2: rehearse A, drag, convert uncited, Keep citing A).
    /// </summary>
    public static string? Pin(PlacementBuildRequest request, PlacementDraftIdentity? live, string? convertedFrom) {
        var reasons = new List<string>();
        // Any present pin binds, blank included (ValidateGenerationPin refuses one first); only null is unpinned.
        if (request.ExpectedGeneration is { } pinned
            && (CanonicalGeneration(pinned) is not { } pinnedGeneration || CanonicalGeneration(live?.Generation) != pinnedGeneration))
            reasons.Add($"Draft generation mismatch: expected '{pinned.Trim()}', found '{live?.Generation ?? "none"}'.");
        if (!string.IsNullOrWhiteSpace(request.ExpectedDraftDigest)) {
            var expected = request.ExpectedDraftDigest!.Trim();
            if (request.Action == PlacementBuildAction.Keep) {
                if (convertedFrom is null)
                    reasons.Add("Draft lineage unproven: the converted increment records no draft it was converted from.");
                else if (!string.Equals(convertedFrom, expected, StringComparison.Ordinal))
                    reasons.Add("Draft content mismatch: the increment was converted from other content than the pinned draft (a member was dragged, resized, re-solved or edited before conversion).");
            } else if (!string.Equals(live?.Digest, expected, StringComparison.Ordinal)) {
                reasons.Add(live == null
                    ? "Draft content mismatch: no draft holds the pinned content."
                    : "Draft content changed since it was pinned (a member was dragged, resized, re-solved, converted or deleted).");
            }
        }
        return reasons.Count == 0 ? null : string.Join(" ", reasons);
    }

    /// <summary>
    ///     The one spelling of a draft generation, shared with the host's <c>canonicalGeneration</c>: trimmed and in
    ///     Revit's lowercase <c>"D"</c> GUID form; null when it is no GUID. Two generations are one draft exactly when
    ///     both canonicalize to the same value, so an uppercase or padded pin of the live draft matches it. The
    ///     trimmed text must itself be that form up to case: .NET's <c>"D"</c> parse also admits a signed or
    ///     <c>0x</c>-prefixed first group, which the host refuses.
    /// </summary>
    public static string? CanonicalGeneration(string? generation) {
        var trimmed = generation?.Trim();
        return Guid.TryParseExact(trimmed, "D", out var guid)
               && guid.ToString("D") is var canonical
               && string.Equals(trimmed, canonical, StringComparison.OrdinalIgnoreCase)
            ? canonical
            : null;
    }

    private static IEnumerable<string> Changes(PlacementDraftMemberFingerprint was, PlacementDraftMemberFingerprint now) {
        if (was.Width != now.Width || was.Height != now.Height || was.Diameter != now.Diameter) yield return "resized";
        if (was.SystemTypeUniqueId != now.SystemTypeUniqueId) yield return "changed system";
        if (was.Mark != now.Mark) yield return "re-marked";
        if (was.Comments != now.Comments) yield return "re-commented";
        if (was.TypeUniqueId != now.TypeUniqueId) yield return "changed type";
        if (was.CategoryId != now.CategoryId || was.IsDuct != now.IsDuct || was.IsPlaceholder != now.IsPlaceholder) yield return "changed kind";
    }

    private static PlacementReplaceDecision.Refused Stale(string why) =>
        new(PlacementFailureKind.StaleDraft, $"REPLACE refused: the converted, unkept increment cannot be proven unchanged: {why}." + Untouched, []);
}
