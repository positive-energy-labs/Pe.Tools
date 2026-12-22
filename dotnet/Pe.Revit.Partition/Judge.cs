using NetTopologySuite.Geometries;

namespace Pe.Revit.Partition;

public static class Judge {
    public const double BandHoldFt = 2.5;

    private const double MinRailRoomSqft = 6.0;

    public const double RejectedIou = 0.6;

    public static (Disposition Disposition, string? Reason) Dispose(FaceFacts f, double levelZ, Knobs knobs, IReadOnlyList<Geometry> rejected) {
        var engineering = JudgeFace(f, levelZ, knobs);
        if (f.Proposal?.IsLocked != true && engineering.Disposition is (Disposition.Accepted or Disposition.Held) &&
            rejected.Any(r => Iou(f.Shape, r) >= RejectedIou))
            return (Disposition.Held, Reasons.Rejected);
        return engineering;
    }

    private static (Disposition Disposition, string? Reason) JudgeFace(FaceFacts f, double levelZ, Knobs knobs) {
        if (f.Kind == FaceKind.Band)
            return f.BandWidthFt is { } w && w > BandHoldFt ? (Disposition.Held, $"envelope-band-{w:0.0}ft") : (Disposition.Excluded, Reasons.Wall);
        if (f.Kind == FaceKind.Contested) return (Disposition.Held, Reasons.NativeOverlap);
        if (f.Proposal is null && f.OwnEdgeEmpty) return (Disposition.Held, Reasons.ZoneEdgeOnly);
        if (f.FloorZ is not { } fz || Math.Abs(fz - levelZ) > knobs.FloorTolFt) return (Disposition.Held, Reasons.NoFloor);
        if (f.CeilingZ is not { } cz) return (Disposition.Held, Reasons.NoCeiling);
        if (cz - fz < knobs.MinHeadroomFt) return (Disposition.Void, Reasons.LowHeadroom);
        if (f.Shape.Area < MinRailRoomSqft) return (Disposition.Held, Reasons.TooSmallTiny);
        if (f.Shape.Area < knobs.MinRoomSqft && f.FloatingFt > Solve.SampleFt) return (Disposition.Held, Reasons.TooSmallFloating);
        if (f.Narrow) return (Disposition.Held, Reasons.TooNarrow);
        if (f.Proposal is null && f.Backed < knobs.InkBackedAcceptMin) return (Disposition.Held, Reasons.Unbacked);
        return (Disposition.Accepted, null);
    }

    private static double Iou(Geometry a, Geometry b) {
        if (!a.EnvelopeInternal.Intersects(b.EnvelopeInternal)) return 0;
        var i = a.Intersection(b).Area;
        return i / (a.Area + b.Area - i);
    }
}
