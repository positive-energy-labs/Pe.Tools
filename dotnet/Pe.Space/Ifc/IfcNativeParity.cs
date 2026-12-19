using System.Numerics;

namespace Pe.Space.Ifc;

/// <summary>One native Revit element sampled inside a linked IFC document in host internal feet.</summary>
public sealed record NativeIfcElementSample(
    long ElementId,
    string RevitUniqueId,
    string? IfcGlobalId,
    string Category,
    double[] HostBox,
    int TriangleCount,
    double[]? SampledHostVertices = null
);

/// <summary>Host Revit memory and API-hold timings captured during a controlled R25 parity drive.</summary>
public sealed record NativeIfcCaptureMetrics(
    long StartPrivateBytes,
    long PeakPrivateBytes,
    long EndPrivateBytes,
    double LongestApiHoldMs,
    double CumulativeApiHoldMs,
    double NativeAcquireWallMs
);

/// <summary>Machine-readable native Revit link capture emitted by a read-only <c>pea script execute</c> probe
/// inside a controlled <c>pe-revit</c> session (disposable copy only; zero model edits).</summary>
public sealed record NativeIfcLinkCapture(
    string ProjectCode,
    string LinkUniqueId,
    long LinkInstanceId,
    string LinkName,
    string LinkRevitVersion,
    string ExternalFileSha256,
    long ExternalFileBytes,
    double[] ToHostMatrix,
    double[] ScopeHostBox,
    NativeIfcCaptureMetrics Metrics,
    IReadOnlyList<NativeIfcElementSample> Elements,
    int UnmatchedNoGuidCount = 0
);

/// <summary>Falsifiable outcome of comparing direct-IFC geometry against live native Revit link geometry.</summary>
public enum IfcNativeParityVerdict {
    VerifiedWithinTolerance,
    SourceHashMismatch,
    InvalidTransform,
    IncompleteCoverage,
    GeometryMismatch
}

/// <summary>Aggregate-only geometric and identity parity receipt (never embeds raw model contents).</summary>
public sealed record IfcNativeParityReport(
    IfcNativeParityVerdict Verdict,
    string ProjectCode,
    bool SourceHashMatched,
    bool ToHostRigid,
    bool DirectCoverageComplete,
    bool DirectGeometryExact,
    int NativeElementsInScope,
    int NativeMissingIfcGuid,
    int MatchedByIfcGuid,
    int OnlyInNativeDisclosed,
    int OnlyInNativeSilentMiss,
    int OnlyInDirectInScope,
    double? AabbErrorP50Ft,
    double? AabbErrorP95Ft,
    double? AabbErrorP99Ft,
    double? AabbErrorMaxFt,
    double? AabbWithinToleranceFraction,
    int SampledVerticesChecked,
    double? SurfaceDistP50Ft,
    double? SurfaceDistP95Ft,
    double? SurfaceDistMaxFt,
    double? SurfaceWithinToleranceFraction,
    double[]? MedianCentroidDeltaFt,
    IReadOnlyList<string> Reasons
);

/// <summary>
///     Compares <see cref="IfcFastReader" /> source-local geometry transformed by a real Revit
///     <c>RevitLinkInstance.GetTotalTransform()</c> against native Revit link elements sampled in the same host scope.
///     Verifies strict SHA-256 pairing, IFC GlobalId matching, AABB bounds, 3D point-to-triangle surface distance,
///     and median centroid shift (which immediately surfaces Internal Origin vs Project Base Point vs Survey Point offsets).
/// </summary>
public static class IfcNativeParity {
    public static IfcNativeParityReport Compare(
        IfcReadResult direct,
        NativeIfcLinkCapture native,
        double aabbToleranceFt = 0.01,
        double surfaceToleranceFt = 0.01,
        double minCoverageFraction = 0.995,
        double minWithinToleranceFraction = 0.99
    ) {
        if (direct is null) throw new ArgumentNullException(nameof(direct));
        if (native is null) throw new ArgumentNullException(nameof(native));

        var reasons = new List<string>();
        var shaMatched = !string.IsNullOrWhiteSpace(native.ExternalFileSha256)
            && string.Equals(direct.Identity.FileSha256, native.ExternalFileSha256, StringComparison.OrdinalIgnoreCase);
        if (!shaMatched)
            reasons.Add("IFC file SHA-256 does not match the linked external file SHA-256 captured from Revit.");

        if (!TryParseFrame(native.ToHostMatrix, out var toHost) || !toHost.IsRigid) {
            reasons.Add("Captured RevitLinkInstance.GetTotalTransform() is missing or not a rigid 4x4 frame.");
            return new IfcNativeParityReport(
                IfcNativeParityVerdict.InvalidTransform, native.ProjectCode, shaMatched, false,
                direct.CoverageComplete, direct.GeometryExact, native.Elements.Count, native.UnmatchedNoGuidCount,
                0, 0, 0, 0, null, null, null, null, null, 0, null, null, null, null, null, reasons);
        }

        if (!shaMatched) {
            return new IfcNativeParityReport(
                IfcNativeParityVerdict.SourceHashMismatch, native.ProjectCode, false, true,
                direct.CoverageComplete, direct.GeometryExact, native.Elements.Count, native.UnmatchedNoGuidCount,
                0, 0, 0, 0, null, null, null, null, null, 0, null, null, null, null, null, reasons);
        }

        var scopeBox = ParseBox(native.ScopeHostBox);
        var byGid = new Dictionary<string, IfcElement>(StringComparer.Ordinal);
        foreach (var e in direct.Elements) {
            if (!byGid.ContainsKey(e.GlobalId)) byGid[e.GlobalId] = e;
        }
        var skippedGids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var sk in direct.SkippedElements) {
            if (!string.IsNullOrWhiteSpace(sk.GlobalId)) skippedGids.Add(sk.GlobalId!);
        }

        var nativeGids = new HashSet<string>(StringComparer.Ordinal);
        var missingGuid = native.UnmatchedNoGuidCount;
        var matched = 0;
        var onlyNativeDisclosed = 0;
        var onlyNativeSilent = 0;

        var aabbDiffs = new List<double>();
        var surfDists = new List<double>();
        var dxList = new List<double>();
        var dyList = new List<double>();
        var dzList = new List<double>();

        foreach (var ne in native.Elements) {
            if (string.IsNullOrWhiteSpace(ne.IfcGlobalId)) {
                missingGuid++;
                continue;
            }
            var gid = ne.IfcGlobalId!;
            nativeGids.Add(gid);

            if (!byGid.TryGetValue(gid, out var de)) {
                if (skippedGids.Contains(gid)) onlyNativeDisclosed++;
                else onlyNativeSilent++;
                continue;
            }

            matched++;
            var nBox = ParseBox(ne.HostBox);
            // Compute exact host AABB from transformed vertices (never 8-corner AABB-of-rotated-AABB inflation under rotated link transforms!).
            var dBox = TransformVertexBounds(toHost, de.LocalVertices);

            var aabbErr = Math.Max(
                Math.Max(Math.Abs(nBox.MinX - dBox.MinX), Math.Abs(nBox.MaxX - dBox.MaxX)),
                Math.Max(
                    Math.Max(Math.Abs(nBox.MinY - dBox.MinY), Math.Abs(nBox.MaxY - dBox.MaxY)),
                    Math.Max(Math.Abs(nBox.MinZ - dBox.MinZ), Math.Abs(nBox.MaxZ - dBox.MaxZ))));
            aabbDiffs.Add(aabbErr);

            dxList.Add(0.5 * ((dBox.MinX + dBox.MaxX) - (nBox.MinX + nBox.MaxX)));
            dyList.Add(0.5 * ((dBox.MinY + dBox.MaxY) - (nBox.MinY + nBox.MaxY)));
            dzList.Add(0.5 * ((dBox.MinZ + dBox.MaxZ) - (nBox.MinZ + nBox.MaxZ)));

            if (ne.SampledHostVertices is { Length: >= 3 } verts && de.TriangleCount > 0) {
                var inv = IfcDirectReconciler.InvertRigid(toHost);
                var count = verts.Length / 3;
                for (var i = 0; i < count; i++) {
                    var hostPt = new Vec3(verts[3 * i], verts[(3 * i) + 1], verts[(3 * i) + 2]);
                    var localPt = inv.Point(hostPt);
                    var minDistSq = MinDistSqToElement(localPt, de.LocalVertices);
                    surfDists.Add(Math.Sqrt(minDistSq));
                }
            }
        }

        // Count direct-IFC elements overlapping the scope box that were not present in native capture
        var invScope = IfcDirectReconciler.TransformBounds(IfcDirectReconciler.InvertRigid(toHost), scopeBox);
        var onlyDirectInScope = 0;
        foreach (var de in direct.Elements) {
            if (de.LocalBox.Overlaps(invScope) && !nativeGids.Contains(de.GlobalId))
                onlyDirectInScope++;
        }

        aabbDiffs.Sort();
        surfDists.Sort();
        dxList.Sort(); dyList.Sort(); dzList.Sort();

        var aabbWithin = aabbDiffs.Count > 0
            ? (double)aabbDiffs.Count(d => d <= aabbToleranceFt) / aabbDiffs.Count
            : (double?)null;
        var surfWithin = surfDists.Count > 0
            ? (double)surfDists.Count(d => d <= surfaceToleranceFt) / surfDists.Count
            : (double?)null;
        double[]? medianDelta = dxList.Count > 0
            ? [Math.Round(Percentile(dxList, 50), 6), Math.Round(Percentile(dyList, 50), 6), Math.Round(Percentile(dzList, 50), 6)]
            : null;

        var nativeWithGuid = nativeGids.Count;
        var cov = nativeWithGuid > 0 ? (double)matched / nativeWithGuid : 0.0;

        if (nativeWithGuid == 0) reasons.Add("Native Revit capture yielded zero elements with IFC_GUID in scope.");
        if (onlyNativeSilent > 0) reasons.Add($"{onlyNativeSilent} native Revit element(s) in scope were silently missed by direct IFC.");
        if (cov < minCoverageFraction) reasons.Add($"Matched IFC_GUID coverage {cov:P2} is below threshold {minCoverageFraction:P2}.");
        if (!direct.CoverageComplete || !direct.GeometryExact)
            reasons.Add($"Direct IFC parser flags CoverageComplete={direct.CoverageComplete}, GeometryExact={direct.GeometryExact}.");
        if (aabbWithin is { } aw && aw < minWithinToleranceFraction)
            reasons.Add($"Only {aw:P2} of matched elements are within {aabbToleranceFt} ft AABB tolerance (max={aabbDiffs[^1]:F4} ft).");
        if (surfWithin is { } sw && sw < minWithinToleranceFraction)
            reasons.Add($"Only {sw:P2} of sampled native vertices are within {surfaceToleranceFt} ft of direct IFC surface (max={surfDists[^1]:F4} ft).");

        IfcNativeParityVerdict verdict;
        if (nativeWithGuid == 0 || (aabbWithin is { } aw2 && aw2 < minWithinToleranceFraction) || (surfWithin is { } sw2 && sw2 < minWithinToleranceFraction)) {
            verdict = IfcNativeParityVerdict.GeometryMismatch;
        } else if (onlyNativeSilent > 0 || cov < minCoverageFraction || !direct.CoverageComplete || !direct.GeometryExact) {
            verdict = IfcNativeParityVerdict.IncompleteCoverage;
        } else {
            verdict = IfcNativeParityVerdict.VerifiedWithinTolerance;
        }

        return new IfcNativeParityReport(
            Verdict: verdict,
            ProjectCode: native.ProjectCode,
            SourceHashMatched: true,
            ToHostRigid: true,
            DirectCoverageComplete: direct.CoverageComplete,
            DirectGeometryExact: direct.GeometryExact,
            NativeElementsInScope: native.Elements.Count,
            NativeMissingIfcGuid: missingGuid,
            MatchedByIfcGuid: matched,
            OnlyInNativeDisclosed: onlyNativeDisclosed,
            OnlyInNativeSilentMiss: onlyNativeSilent,
            OnlyInDirectInScope: onlyDirectInScope,
            AabbErrorP50Ft: aabbDiffs.Count > 0 ? Math.Round(Percentile(aabbDiffs, 50), 6) : null,
            AabbErrorP95Ft: aabbDiffs.Count > 0 ? Math.Round(Percentile(aabbDiffs, 95), 6) : null,
            AabbErrorP99Ft: aabbDiffs.Count > 0 ? Math.Round(Percentile(aabbDiffs, 99), 6) : null,
            AabbErrorMaxFt: aabbDiffs.Count > 0 ? Math.Round(aabbDiffs[^1], 6) : null,
            AabbWithinToleranceFraction: aabbWithin is { } f1 ? Math.Round(f1, 6) : null,
            SampledVerticesChecked: surfDists.Count,
            SurfaceDistP50Ft: surfDists.Count > 0 ? Math.Round(Percentile(surfDists, 50), 6) : null,
            SurfaceDistP95Ft: surfDists.Count > 0 ? Math.Round(Percentile(surfDists, 95), 6) : null,
            SurfaceDistMaxFt: surfDists.Count > 0 ? Math.Round(surfDists[^1], 6) : null,
            SurfaceWithinToleranceFraction: surfWithin is { } f2 ? Math.Round(f2, 6) : null,
            MedianCentroidDeltaFt: medianDelta,
            Reasons: reasons);
    }

    private static bool TryParseFrame(double[]? m, out Frame3 frame) {
        frame = Frame3.Identity;
        if (m is not { Length: 16 }) return false;
        frame = new Frame3(
            new Vec3(m[12], m[13], m[14]),
            new Vec3(m[0], m[1], m[2]),
            new Vec3(m[4], m[5], m[6]),
            new Vec3(m[8], m[9], m[10]));
        return true;
    }

    private static Aabb ParseBox(double[] b) =>
        b is { Length: 6 } ? new Aabb(b[0], b[1], b[2], b[3], b[4], b[5]) : Aabb.Empty;

    private static Aabb TransformVertexBounds(Frame3 toHost, Vector3[] localVerts) {
        var box = Aabb.Empty;
        for (var i = 0; i < localVerts.Length; i++) {
            var v = localVerts[i];
            box = box.Include(toHost.Point(new Vec3(v.X, v.Y, v.Z)));
        }
        return box;
    }

    private static double Percentile(List<double> sorted, double p) {
        if (sorted.Count == 0) return 0;
        var idx = (p / 100.0) * (sorted.Count - 1);
        var lo = (int)Math.Floor(idx);
        var hi = (int)Math.Ceiling(idx);
        return lo == hi ? sorted[lo] : sorted[lo] + ((sorted[hi] - sorted[lo]) * (idx - lo));
    }

    private static double MinDistSqToElement(Vec3 p, Vector3[] verts) {
        var best = double.MaxValue;
        var triCount = verts.Length / 3;
        for (var t = 0; t < triCount; t++) {
            var v = t * 3;
            var a = new Vec3(verts[v].X, verts[v].Y, verts[v].Z);
            var b = new Vec3(verts[v + 1].X, verts[v + 1].Y, verts[v + 1].Z);
            var c = new Vec3(verts[v + 2].X, verts[v + 2].Y, verts[v + 2].Z);
            var d = PointTriangleDistSq(p, a, b, c);
            if (d < best) {
                best = d;
                if (best <= 1e-12) return 0;
            }
        }
        return best;
    }

    /// <summary>Exact closest-point squared distance from 3D point <paramref name="p" /> to triangle (a, b, c) (Ericson).</summary>
    internal static double PointTriangleDistSq(Vec3 p, Vec3 a, Vec3 b, Vec3 c) {
        var ab = b - a;
        var ac = c - a;
        var ap = p - a;
        var d1 = ab.Dot(ap);
        var d2 = ac.Dot(ap);
        if (d1 <= 0 && d2 <= 0) return ap.Dot(ap);

        var bp = p - b;
        var d3 = ab.Dot(bp);
        var d4 = ac.Dot(bp);
        if (d3 >= 0 && d4 <= d3) return bp.Dot(bp);

        var vc = (d1 * d4) - (d3 * d2);
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
            var v = d1 / (d1 - d3);
            var d = p - (a + (ab * v));
            return d.Dot(d);
        }

        var cp = p - c;
        var d5 = ab.Dot(cp);
        var d6 = ac.Dot(cp);
        if (d6 >= 0 && d5 <= d6) return cp.Dot(cp);

        var vb = (d5 * d2) - (d1 * d6);
        if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            var w = d2 / (d2 - d6);
            var d = p - (a + (ac * w));
            return d.Dot(d);
        }

        var va = (d3 * d6) - (d5 * d4);
        if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
            var w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
            var d = p - (b + ((c - b) * w));
            return d.Dot(d);
        }

        var denom = 1.0 / (va + vb + vc);
        var v2 = vb * denom;
        var w2 = vc * denom;
        var diff = p - (a + (ab * v2) + (ac * w2));
        return diff.Dot(diff);
    }
}
