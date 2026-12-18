using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Serialization;

namespace Pe.Shared.RevitData.Placement;

/// <summary>One target terminal connector bound into a Placement draft digest.</summary>
public sealed record PlacementDraftTargetFingerprint(
    string Key,
    string? TerminalUniqueId,
    int ConnectorId,
    bool Connect,
    bool Occupied
);

/// <summary>
///     One recorded member bound into a Placement draft digest. Every member binds its designer metadata: Mark and
///     Comments (<c>ALL_MODEL_INSTANCE_COMMENTS</c>, which Placement writes inside its own unit and Revit never rewrites).
///     Ducts (<see cref="IsDuct" /> = true) also bind their placeholder flag, dimensions, explicit
///     <c>RBS_DUCT_SYSTEM_TYPE_PARAM</c> and element type (<see cref="TypeUniqueId" />, so a same-size duct type swap is an
///     edit). Fittings (<see cref="IsDuct" /> = false) bind neither <see cref="SystemTypeUniqueId" />, because Revit
///     populates a fitting's read-only system type only after <c>Transaction.Commit()</c> (Stage A = null, post-commit =
///     Supply Air; w5-r25-keep-digest-mismatch), nor their family symbol, which has no live proof yet of staying put
///     across commit; any duct system or type change or joint break is caught directly on the ducts and joint graph.
/// </summary>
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

/// <summary>Canonical identity binding hashed by <see cref="PlacementDraftDigest.Compute" />.</summary>
public sealed record PlacementDraftBinding(
    string DocumentKey,
    Guid Generation,
    string? LevelUniqueId,
    string? SystemTypeUniqueId,
    IReadOnlyList<PlacementDraftTargetFingerprint> Targets,
    IReadOnlyList<PlacementDraftMemberFingerprint> Members
);

/// <summary>Single portable owner of Placement draft/increment identity hashing.</summary>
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

    /// <summary>
    ///     The draft's content as it stands: its identity (<see cref="Compute" />) plus each present member's live
    ///     geometry to 1e-6 ft. A drag changes this digest though not the identity digest (which deliberately lets a
    ///     dragged placeholder convert), so a pin on it binds exactly the draft a rehearsal converted.
    /// </summary>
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

/// <summary>One physical joint between two converted members, or a member and its terminal: an ordinally sorted pair
/// of UniqueIds (<see cref="Of" />), so a joint read from either side is the same joint.</summary>
public sealed record PlacementJoint(string A, string B) {
    public static PlacementJoint Of(string a, string b) =>
        string.CompareOrdinal(a, b) <= 0 ? new PlacementJoint(a, b) : new PlacementJoint(b, a);

    public override string ToString() => $"{A}–{B}";
}

/// <summary>A clearance verdict read at Keep.</summary>
public enum PlacementClearanceVerdict { Clear, Blocked, Unknown }

/// <summary>One clearance check of a converted run or fitting against the current model.</summary>
public sealed record PlacementClearanceReading(
    string Subject,
    PlacementClearanceVerdict Verdict,
    string? Blocker = null,
    bool TerminalLoop = false
);

/// <summary>
///     What Keep read from the model before it releases ownership of a converted increment: the members the record
///     names and those still present, whether their recorded identity (size, system) and converted geometry still
///     hold, the joint graph Convert proved and the one standing now, and a fresh clearance check of the converted
///     runs and fittings against the current model.
/// </summary>
public sealed record PlacementKeepEvidence(
    IReadOnlyList<string> RecordedMembers,
    IReadOnlyList<string> PresentMembers,
    bool IdentityIntact,
    IReadOnlyList<string> MovedMembers,
    IReadOnlyList<PlacementJoint>? RecordedJoints,
    IReadOnlyList<PlacementJoint> PresentJoints,
    IReadOnlyList<PlacementClearanceReading> Clearance
);

/// <summary>
///     Keep's proof. Only <see cref="PlacementKeepRules.Decide" /> makes one, and a kept outcome cannot be built
///     without one (<see cref="PlacementBuildRules.KeptOutcome" />): its stamps are what Keep verified, never literals.
/// </summary>
public sealed class PlacementKeepProof {
    internal PlacementKeepProof(int members, int joints, int clearanceChecks) =>
        (Members, Joints, ClearanceChecks) = (members, joints, clearanceChecks);

    public int Members { get; }
    public int Joints { get; }
    public int ClearanceChecks { get; }

    /// <summary>Every joint Convert proved still connects, read from connectors now.</summary>
    public bool JointsVerified => true;

    /// <summary>Every converted run and fitting read clear against the current model.</summary>
    public bool ClearanceVerified => ClearanceChecks > 0;
}

/// <summary>Keep either proves the increment or refuses it, leaving it recorded and replaceable.</summary>
public abstract record PlacementKeepDecision {
    private PlacementKeepDecision() { }

    public sealed record Proven(PlacementKeepProof Proof) : PlacementKeepDecision;

    public sealed record Refused(PlacementFailureKind Kind, string Reason, string? Blocker) : PlacementKeepDecision;
}

public static class PlacementKeepRules {
    private const string Stays = " Nothing was released: the increment stays recorded and replaceable.";

    /// <summary>
    ///     Proves a converted increment from what Keep read, or refuses it. Missing evidence is never a pass: no joint
    ///     graph recorded, or no clearance check, refuses as unresolved.
    /// </summary>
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
