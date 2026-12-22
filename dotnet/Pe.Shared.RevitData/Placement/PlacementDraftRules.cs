using System.ComponentModel;
namespace Pe.Shared.RevitData.Placement;

[Description(
    "The native identity of one Placement draft as it stands now: its solve generation and a digest of its content\n" +
    "(Content: the record's identity binding plus every member's live geometry).\n" +
    "A rehearsal of \"convert the current draft\" records the identity it converted; a build citing that rehearsal is\n" +
    "pinned to it (ExpectedGeneration, ExpectedDraftDigest).\n            ")]
public sealed record PlacementDraftIdentity(string Generation, string Digest);

public sealed record PlacementMemberState(PlacementDraftMemberFingerprint Fingerprint, IReadOnlyList<double> Geometry);

public sealed record PlacementDraftSnapshot(
    bool Converted,
    bool IdentityIntact,
    IReadOnlyList<string> Owned,
    IReadOnlyList<PlacementMemberState>? Recorded,
    IReadOnlyList<PlacementMemberState> Present,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints
);

public abstract record PlacementReplaceDecision {
    private PlacementReplaceDecision() { }

    public sealed record Replace : PlacementReplaceDecision;

    public sealed record Refused(PlacementFailureKind Kind, string Reason, IReadOnlyList<string> Edited) : PlacementReplaceDecision;
}

public static class PlacementDraftRules {
    private const double Tolerance = 1e-6;
    private const string Untouched = " Nothing was deleted: the increment and every edit stand. Keep the edits by hand, or call Cleanup() to discard the whole increment, edits included, before solving again.";

    public static bool SameGeometry(IReadOnlyList<double> a, IReadOnlyList<double> b) =>
        a.Count == b.Count && a.Zip(b, (x, y) => Math.Abs(x - y) <= Tolerance).All(same => same);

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

    public static string? Pin(PlacementBuildRequest request, PlacementDraftIdentity? live, string? convertedFrom) {
        var reasons = new List<string>();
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
