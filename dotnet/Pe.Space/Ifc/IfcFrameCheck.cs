namespace Pe.Space.Ifc;

/// <summary>One matched element pair for the M1-e shared-frame check (both boxes in the link document's own frame, in feet).</summary>
public readonly record struct IfcFrameSample(string GlobalId, Aabb RevitLinkBox, Aabb IfcWorldBox);

/// <summary>Result of the M1-e shared-frame check. Fit nothing: pass only when every checked box face agrees within tolerance.</summary>
public sealed record IfcFrameCheckResult(bool Passed, string? FallbackReason, int MatchedSamples, double MaxFaceDeviationFt, string? WorstGlobalId = null);

/// <summary>Portable M1-e shared-frame check: 8-16 corner faceted elements, 0.003 ft per box face, zero fitting.</summary>
public static class IfcFrameCheck {
    public const double ToleranceFt = 0.003;
    public const int MinSamples = 8, TargetSamples = 16;

    public static IfcFrameCheckResult? CheckFreshness(bool ifcExists, DateTime? ifcLastWriteUtc, DateTime? linkLastWriteUtc) =>
        !ifcExists ? new(false, "ifc-file-missing", 0, 0)
        : ifcLastWriteUtc is null || linkLastWriteUtc is null ? new(false, "ifc-timestamp-unavailable", 0, 0)
        : ifcLastWriteUtc.Value > linkLastWriteUtc.Value ? new(false, "ifc-newer-than-link", 0, 0)
        : null;

    public static List<T> SelectCornerCandidates<T>(IReadOnlyList<T> candidates, Func<T, Aabb> boxOf) {
        if (candidates.Count <= TargetSamples) return [.. candidates];
        var centers = candidates.Select(c => { var b = boxOf(c); return new Vec3((b.MinX + b.MaxX) * 0.5, (b.MinY + b.MaxY) * 0.5, (b.MinZ + b.MaxZ) * 0.5); }).ToArray();
        var chosen = new HashSet<int>();
        var result = new List<T>(TargetSamples);
        for (var oct = 0; oct < 8; oct++) {
            double sx = (oct & 1) == 0 ? -1 : 1, sy = (oct & 2) == 0 ? -1 : 1, sz = (oct & 4) == 0 ? -1 : 1;
            for (var pick = 0; pick < 2 && result.Count < TargetSamples; pick++) {
                var best = -1; var bestScore = double.MinValue;
                for (var i = 0; i < centers.Length; i++) {
                    if (chosen.Contains(i)) continue;
                    var score = sx * centers[i].X + sy * centers[i].Y + sz * centers[i].Z;
                    if (score > bestScore) { bestScore = score; best = i; }
                }
                if (best >= 0) { chosen.Add(best); result.Add(candidates[best]); }
            }
        }
        return result;
    }

    public static IfcFrameCheckResult Evaluate(IReadOnlyList<IfcFrameSample> samples) {
        if (samples.Count < MinSamples) return new(false, "too-few-matches", samples.Count, 0);
        var maxDev = 0.0; string? worstId = null;
        foreach (var s in samples) {
            if (!BoxCoverage.IsValid(s.RevitLinkBox) || !BoxCoverage.IsValid(s.IfcWorldBox))
                return new(false, "invalid-bounds", samples.Count, double.PositiveInfinity, s.GlobalId);
            var dev = MaxFaceDelta(s.RevitLinkBox, s.IfcWorldBox);
            if (dev > maxDev) { maxDev = dev; worstId = s.GlobalId; }
        }
        return maxDev > ToleranceFt ? new(false, "frame-mismatch", samples.Count, maxDev, worstId) : new(true, null, samples.Count, maxDev, worstId);
    }

    public static double MaxFaceDelta(Aabb a, Aabb b) => Math.Max(
        Math.Max(Math.Abs(a.MinX - b.MinX), Math.Abs(a.MaxX - b.MaxX)),
        Math.Max(Math.Max(Math.Abs(a.MinY - b.MinY), Math.Abs(a.MaxY - b.MaxY)), Math.Max(Math.Abs(a.MinZ - b.MinZ), Math.Abs(a.MaxZ - b.MaxZ))));
}
