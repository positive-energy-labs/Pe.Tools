using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Placement;

public sealed record PlacementDraftTargetFingerprint(
    string Key,
    string? TerminalUniqueId,
    int ConnectorId,
    bool Connect,
    bool Occupied
);

public sealed record PlacementDraftMemberFingerprint(
    string UniqueId,
    long? CategoryId,
    string? Mark,
    bool IsDuct,
    bool? IsPlaceholder,
    string? Width,
    string? Height,
    string? Diameter,
    string? SystemTypeUniqueId,
    string? Comments,
    string? TypeUniqueId
);

public sealed record PlacementDraftBinding(
    string DocumentKey,
    Guid Generation,
    string? LevelUniqueId,
    string? SystemTypeUniqueId,
    IReadOnlyList<PlacementDraftTargetFingerprint> Targets,
    IReadOnlyList<PlacementDraftMemberFingerprint> Members
);

public static class PlacementDraftDigest {
    private static readonly JsonSerializerSettings Json = new() {
        Formatting = Formatting.Indented,
        ContractResolver = new CamelCasePropertyNamesContractResolver()
    };

    public static string Compute(PlacementDraftBinding binding) {
        var payload = new {
            Document = binding.DocumentKey,
            binding.Generation,
            Level = binding.LevelUniqueId,
            System = binding.SystemTypeUniqueId,
            Targets = binding.Targets.Select(p => new {
                p.Key,
                Terminal = p.TerminalUniqueId,
                p.ConnectorId,
                p.Connect,
                p.Occupied
            }),
            Members = binding.Members.Select(m => new {
                m.UniqueId,
                Category = m.CategoryId,
                m.Mark,
                Placeholder = m.IsDuct ? m.IsPlaceholder : null,
                m.Width,
                m.Height,
                m.Diameter,
                System = m.IsDuct ? m.SystemTypeUniqueId : null,
                m.Comments,
                Type = m.IsDuct ? m.TypeUniqueId : null
            })
        };
        return Hash(payload);
    }

    public static string Content(PlacementDraftBinding binding, IReadOnlyDictionary<string, IReadOnlyList<double>> geometry) =>
        Hash(new {
            Identity = Compute(binding),
            Geometry = geometry.OrderBy(g => g.Key, StringComparer.Ordinal).Select(g => new {
                UniqueId = g.Key,
                Points = g.Value.Select(v => v.ToString("F6", System.Globalization.CultureInfo.InvariantCulture))
            })
        });

    private static string Hash(object payload) {
        using var hash = SHA256.Create();
        return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(payload, Json))));
    }
}

public sealed record PlacementJoint(string A, string B) {
    public static PlacementJoint Of(string a, string b) =>
        string.CompareOrdinal(a, b) <= 0 ? new PlacementJoint(a, b) : new PlacementJoint(b, a);

    public override string ToString() => $"{A}–{B}";
}

public enum PlacementClearanceVerdict { Clear, Blocked, Unknown }

public sealed record PlacementClearanceReading(
    string Subject,
    PlacementClearanceVerdict Verdict,
    string? Blocker = null,
    bool TerminalLoop = false
);

public sealed record PlacementKeepEvidence(
    IReadOnlyList<string> RecordedMembers,
    IReadOnlyList<string> PresentMembers,
    bool IdentityIntact,
    IReadOnlyList<string> MovedMembers,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints,
    IReadOnlyList<PlacementClearanceReading> Clearance
);

public sealed class PlacementKeepProof {
    internal PlacementKeepProof(int members, int joints, int clearanceChecks) =>
        (Members, Joints, ClearanceChecks) = (members, joints, clearanceChecks);

    public int Members { get; }
    public int Joints { get; }
    public int ClearanceChecks { get; }

    public bool JointsVerified => true;

    public bool ClearanceVerified => ClearanceChecks > 0;
}

public abstract record PlacementKeepDecision {
    private PlacementKeepDecision() { }

    public sealed record Proven(PlacementKeepProof Proof) : PlacementKeepDecision;

    public sealed record Refused(PlacementFailureKind Kind, string Reason, string? Blocker) : PlacementKeepDecision;
}

public static class PlacementKeepRules {
    private const string Stays = " Nothing was released: the increment stays recorded and replaceable.";

    public static PlacementKeepDecision Decide(PlacementKeepEvidence evidence) {
        if (evidence.RecordedMembers.Count == 0)
            return Refuse(PlacementFailureKind.StaleDraft, "KEEP refused: no converted increment is recorded. Commit() first, then Keep().");
        var missing = evidence.RecordedMembers.Except(evidence.PresentMembers, StringComparer.Ordinal).ToList();
        if (missing.Count > 0)
            return Refuse(PlacementFailureKind.StaleDraft, $"KEEP refused: recorded members {string.Join(", ", missing)} are no longer in the model.");
        if (!evidence.IdentityIntact)
            return Refuse(PlacementFailureKind.StaleDraft, "KEEP refused: a recorded member was resized, re-marked, re-commented, re-typed or changed system since conversion.");
        if (evidence.MovedMembers.Count > 0)
            return Refuse(PlacementFailureKind.StaleDraft, $"KEEP refused: converted members {string.Join(", ", evidence.MovedMembers)} moved since conversion.");
        if (evidence.RecordedJoints is not { } recorded)
            return Refuse(PlacementFailureKind.UnresolvedCheck, "KEEP refused: the conversion recorded no joint graph to verify.");
        var present = new HashSet<PlacementJoint>(evidence.PresentJoints);
        var broken = recorded.Where(j => !present.Contains(j)).ToList();
        if (broken.Count > 0)
            return Refuse(PlacementFailureKind.JointFailure, $"KEEP refused: joints {string.Join(", ", broken)} are no longer connected.");
        if (evidence.Clearance.Count == 0)
            return Refuse(PlacementFailureKind.UnresolvedCheck, "KEEP refused: no clearance check ran against the current model.");
        var open = evidence.Clearance
            .Where(c => c.Verdict != PlacementClearanceVerdict.Clear)
            .OrderBy(c => c.TerminalLoop ? 0 : c.Verdict == PlacementClearanceVerdict.Blocked ? 1 : 2)
            .FirstOrDefault();
        if (open is not null) {
            var kind = open.TerminalLoop ? PlacementFailureKind.TerminalLoop
                : open.Verdict == PlacementClearanceVerdict.Blocked ? PlacementFailureKind.Collision
                : PlacementFailureKind.UnresolvedCheck;
            return Refuse(kind, $"KEEP refused: {open.Subject} is {open.Verdict.ToString().ToUpperInvariant()} against the current model" +
                                (open.Blocker is { } b ? $" (blocker {b})." : "."), open.Blocker);
        }
        return new PlacementKeepDecision.Proven(new PlacementKeepProof(evidence.RecordedMembers.Count, recorded.Count, evidence.Clearance.Count));
    }

    private static PlacementKeepDecision.Refused Refuse(PlacementFailureKind kind, string reason, string? blocker = null) =>
        new(kind, reason + Stays, blocker);
}
