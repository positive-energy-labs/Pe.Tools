namespace Pe.Space.Ifc;

/// <summary>Evaluates IFC length units, placements, mapped items, and strictly faceted 3D representations in feet.</summary>
internal sealed class IfcGeometry {
    private const double MetresPerFoot = 0.3048;

    private readonly StepFile _file;
    private readonly Dictionary<int, Frame3> _placementCache = [], _axis3Cache = [];
    private readonly Dictionary<int, bool> _repFacetedCache = [];
    private readonly List<byte[]> _scratchPool = [];
    private readonly List<int> _boundScratch = new(8), _loopScratch = new(16), _idxScratch = new(16);
    private byte[] _leafFallback = new byte[4096];

    internal double LengthToFeet { get; }
    internal IfcGeometry(StepFile file) { this._file = file; this.LengthToFeet = this.ResolveLengthToFeet(); }

    private bool Read(int id, int depth, out byte[] buf, out int len) {
        while (this._scratchPool.Count <= depth) this._scratchPool.Add(new byte[4096]);
        buf = this._scratchPool[depth];
        var ok = this._file.TryReadRecord(id, ref buf, out len);
        this._scratchPool[depth] = buf;
        return ok;
    }

    private bool ReadLeaf(int id, out byte[] buf, out int start, out int end) =>
        this._file.TryReadLeaf(id, ref this._leafFallback, out buf, out start, out end);

    private double ResolveLengthToFeet() {
        var unitAssignId = 0;
        if (this._file.ProjectIds.Count > 0 && this.Read(this._file.ProjectIds[0], 0, out var buf, out var len)) {
            var p = 0;
            if (StepParse.TryReadEntityName(buf, ref p, len, out _, out _) && StepParse.SkipArgs(buf, ref p, len, 8)) unitAssignId = StepParse.ReadRef(buf, ref p, len);
        }
        if (unitAssignId == 0 && this._file.UnitAssignmentIds.Count > 0) unitAssignId = this._file.UnitAssignmentIds[0];
        if (unitAssignId == 0 || !this.Read(unitAssignId, 0, out var ubuf, out var ulen)) return 1.0 / MetresPerFoot;
        var up = 0; StepParse.TryReadEntityName(ubuf, ref up, ulen, out _, out _);
        foreach (var uid in StepParse.ReadRefList(ubuf, ref up, ulen)) {
            if (!this.TryReadUnit(uid, 1, out var kind, out var factor) || factor <= 0 || kind != "LENGTHUNIT") continue;
            return Math.Abs(factor - MetresPerFoot) < 1e-12 ? 1.0 : Math.Abs(factor - 0.0254) < 1e-12 ? 1.0 / 12.0 : factor / MetresPerFoot;
        }
        return 1.0 / MetresPerFoot;
    }

    private bool TryReadUnit(int id, int depth, out string unitType, out double toSi) {
        unitType = ""; toSi = 0;
        if (depth > 8 || !this.Read(id, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl) || !StepParse.SkipArgs(buf, ref p, len, 1)) return false;
        unitType = StepParse.ReadEnum(buf, ref p, len) ?? ""; StepParse.Comma(buf, ref p, len);
        if (StepParse.Eq(buf, ns, nl, "IFCSIUNIT")) {
            var scale = StepParse.ReadEnum(buf, ref p, len) switch { "MILLI" => 1e-3, "CENTI" => 1e-2, "DECI" => 1e-1, "KILO" => 1e3, "MICRO" => 1e-6, "NANO" => 1e-9, "MEGA" => 1e6, "GIGA" => 1e9, "HECTO" => 1e2, "DECA" => 1e1, _ => 1.0 };
            toSi = StepParse.NextEnum(buf, ref p, len) == "METRE" ? scale : 0; return toSi > 0;
        }
        if (!StepParse.Eq(buf, ns, nl, "IFCCONVERSIONBASEDUNIT")) return false;
        var unitName = StepParse.ReadString(buf, ref p, len);
        if (StepParse.NextRef(buf, ref p, len) is > 0 and var convRef && this.Read(convRef, depth + 1, out var mbuf, out var mlen)) {
            var mp = 0; StepParse.TryReadEntityName(mbuf, ref mp, mlen, out _, out _);
            var val = StepParse.ReadDouble(mbuf, ref mp, mlen);
            if (val > 0 && StepParse.NextRef(mbuf, ref mp, mlen) is > 0 and var baseId && this.TryReadUnit(baseId, depth + 2, out _, out var baseToSi)) { toSi = val * baseToSi; return true; }
        }
        toSi = unitName?.ToUpperInvariant() switch { "FOOT" or "FEET" => MetresPerFoot, "INCH" or "INCHES" => 0.0254, _ => 0 };
        return toSi > 0;
    }

    internal bool TryReadPlacement(int placementId, out Frame3 frame, int depth = 0) {
        frame = Frame3.Identity;
        if (placementId <= 0) return true;
        if (depth > 64) return false;
        if (this._placementCache.TryGetValue(placementId, out var cached)) { frame = cached; return true; }
        if (!this.Read(placementId, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl) || !StepParse.Eq(buf, ns, nl, "IFCLOCALPLACEMENT")) return false;
        int parentId = StepParse.ReadRef(buf, ref p, len), relId = StepParse.NextRef(buf, ref p, len);
        if (!this.TryReadPlacement(parentId, out var parent, depth + 1) || !this.TryReadAxis2Placement3D(relId, depth + 1, out var local)) return false;
        frame = this._placementCache[placementId] = parent.IsIdentity ? local : local.IsIdentity ? parent : parent.Compose(local);
        return true;
    }

    private bool TryReadAxis2Placement3D(int id, int depth, out Frame3 frame) {
        frame = Frame3.Identity;
        if (id <= 0) return true;
        if (this._axis3Cache.TryGetValue(id, out var cached)) { frame = cached; return true; }
        if (!this.Read(id, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return false;
        var is2d = StepParse.Eq(buf, ns, nl, "IFCAXIS2PLACEMENT2D");
        if (!is2d && !StepParse.Eq(buf, ns, nl, "IFCAXIS2PLACEMENT3D")) return false;
        var loc = StepParse.ReadRef(buf, ref p, len) is > 0 and var locId ? this.ReadPoint3(locId) : default;
        if (is2d) {
            var rx = StepParse.NextRef(buf, ref p, len) is > 0 and var rId ? this.ReadDir2(rId) : new Vec2(1, 0);
            frame = this._axis3Cache[id] = new Frame3(loc, new(rx.X, rx.Y, 0), new(-rx.Y, rx.X, 0), Vec3.UnitZ);
            return true;
        }
        int axisId = StepParse.NextRef(buf, ref p, len), refId = StepParse.NextRef(buf, ref p, len);
        var z = axisId > 0 ? this.ReadDir3(axisId) : Vec3.UnitZ;
        var x = FirstProj(z, refId > 0 ? this.ReadDir3(refId) : Vec3.UnitX);
        frame = this._axis3Cache[id] = new Frame3(loc, x, z.Cross(x), z);
        return true;
    }

    private Frame3 ReadTransformOperator(int id, int depth) {
        if (id <= 0 || !this.Read(id, depth, out var buf, out var len)) return Frame3.Identity;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return Frame3.Identity;
        bool is2d = StepParse.Starts(buf, ns, nl, "IFCCARTESIANTRANSFORMATIONOPERATOR2D"), isNonUniform = nl > 36 && StepParse.Eq(buf, ns + nl - 10, 10, "NONUNIFORM");
        int a1Id = StepParse.ReadRef(buf, ref p, len), a2Id = StepParse.NextRef(buf, ref p, len), origId = StepParse.NextRef(buf, ref p, len);
        var s1 = StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? 1.0 : 1.0;
        var origin = origId > 0 ? this.ReadPoint3(origId) : default;
        if (is2d) {
            var s2 = isNonUniform && StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? s1 : s1;
            var u1 = a1Id > 0 ? this.ReadDir2(a1Id) : new Vec2(1, 0);
            var u2 = new Vec2(-u1.Y, u1.X); if (a2Id > 0 && (this.ReadDir2(a2Id).X * u2.X + this.ReadDir2(a2Id).Y * u2.Y) < 0) u2 = new(-u2.X, -u2.Y);
            return new(origin, new Vec3(u1.X, u1.Y, 0) * s1, new Vec3(u2.X, u2.Y, 0) * s2, Vec3.UnitZ);
        }
        var a3Id = StepParse.NextRef(buf, ref p, len);
        double s2_3 = isNonUniform && StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? s1 : s1;
        double s3_3 = isNonUniform && StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? s1 : s1;
        var z = a3Id > 0 ? this.ReadDir3(a3Id) : Vec3.UnitZ;
        var x = FirstProj(z, a1Id > 0 ? this.ReadDir3(a1Id) : Vec3.UnitX);
        var yBase = z.Cross(x);
        var y = (a2Id > 0 ? this.ReadDir3(a2Id) : Vec3.UnitY).Dot(yBase) < -1e-9 ? yBase * -1.0 : yBase;
        return new(origin, x * s1, y * s2_3, z * s3_3);
    }

    private static Vec3 FirstProj(Vec3 axis, Vec3 candidate) {
        var pr = candidate - axis * axis.Dot(candidate);
        if (pr.Length > 1e-9) return pr.Normalized();
        var alt = Math.Abs(axis.X) < 0.9 ? Vec3.UnitX : Vec3.UnitY;
        return (alt - axis * axis.Dot(alt)).Normalized();
    }

    private Vec3 ReadTriple(int id, double scale) {
        if (!this.ReadLeaf(id, out var buf, out var p, out var end)) return default;
        StepParse.TryReadEntityName(buf, ref p, end, out _, out _);
        return StepParse.Consume(buf, ref p, end, (byte)'(')
            ? new(StepParse.ReadDouble(buf, ref p, end) * scale, StepParse.NextDouble(buf, ref p, end) * scale, StepParse.NextDouble(buf, ref p, end) * scale) : default;
    }

    private Vec3 ReadPoint3(int id) => this.ReadTriple(id, this.LengthToFeet);
    private Vec3 ReadDir3(int id) { var v = this.ReadTriple(id, 1.0); return v.Length > 1e-12 ? v.Normalized() : Vec3.UnitZ; }
    private Vec2 ReadDir2(int id) { var v = this.ReadTriple(id, 1.0); var l = Math.Sqrt(v.X * v.X + v.Y * v.Y); return l > 1e-12 ? new(v.X / l, v.Y / l) : new(1, 0); }

    internal sealed class EmitState {
        internal readonly List<Triangle3> Triangles = [];
        internal bool SawBody, SawSolid, SawBoolean, SawCurveOnly, SawUnsupported;
        internal string? UnsupportedClass;
    }

    private List<int> SelectBodyReps(int shapeId, out bool sawCurve) {
        sawCurve = false; List<int> body = [], fallback = [];
        if (!this.Read(shapeId, 0, out var buf, out var len)) return body;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 2)) return body;
        foreach (var rid in StepParse.ReadRefList(buf, ref p, len)) {
            if (!this.ReadLeaf(rid, out var rbuf, out var rp, out var rend) || !StepParse.TryReadEntityName(rbuf, ref rp, rend, out var ns, out var nl) || !StepParse.Eq(rbuf, ns, nl, "IFCSHAPEREPRESENTATION")) continue;
            StepParse.SkipArgs(rbuf, ref rp, rend, 1);
            var ident = StepParse.ReadString(rbuf, ref rp, rend) ?? ""; StepParse.Comma(rbuf, ref rp, rend);
            var repType = StepParse.ReadString(rbuf, ref rp, rend) ?? "";
            var isCurve = repType.IndexOf("Curve", StringComparison.OrdinalIgnoreCase) >= 0 || ident.Equals("Axis", StringComparison.OrdinalIgnoreCase) || ident.Equals("FootPrint", StringComparison.OrdinalIgnoreCase) || ident.Equals("Annotation", StringComparison.OrdinalIgnoreCase);
            if (isCurve || ident.Equals("Box", StringComparison.OrdinalIgnoreCase) || ident.Equals("Reference", StringComparison.OrdinalIgnoreCase) || ident.Equals("Profile", StringComparison.OrdinalIgnoreCase) || ident.Equals("SurveyPoints", StringComparison.OrdinalIgnoreCase) || ident.Equals("CoG", StringComparison.OrdinalIgnoreCase) || repType.Equals("BoundingBox", StringComparison.OrdinalIgnoreCase) || repType.Equals("Point", StringComparison.OrdinalIgnoreCase) || repType.Equals("PointCloud", StringComparison.OrdinalIgnoreCase) || repType.Equals("Annotation2D", StringComparison.OrdinalIgnoreCase)) { if (isCurve) sawCurve = true; continue; }
            (ident.Equals("Body", StringComparison.OrdinalIgnoreCase) || ident.Length == 0 ? body : fallback).Add(rid);
        }
        return body.Count > 0 ? body : fallback;
    }

    internal bool IsShapeFaceted(int shapeId) { var c = this.SelectBodyReps(shapeId, out _); return c.Count > 0 && c.All(rid => this.IsRepFaceted(rid, 1)); }

    private bool IsRepFaceted(int repId, int depth) {
        if (depth > 32) return false;
        if (this._repFacetedCache.TryGetValue(repId, out var cached)) return cached;
        this._repFacetedCache[repId] = false;
        if (!this.Read(repId, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 3)) return false;
        var items = StepParse.ReadRefList(buf, ref p, len);
        if (items.Length == 0) return false;
        foreach (var itemId in items) {
            if (itemId <= 0 || !this.Read(itemId, depth + 1, out var ibuf, out var ilen)) return false;
            var ip = 0;
            if (!StepParse.TryReadEntityName(ibuf, ref ip, ilen, out var ns, out var nl)) return false;
            if (StepParse.Eq(ibuf, ns, nl, "IFCPOLYGONALFACESET") || StepParse.Eq(ibuf, ns, nl, "IFCTRIANGULATEDFACESET") || StepParse.Eq(ibuf, ns, nl, "IFCFACETEDBREP") || StepParse.Eq(ibuf, ns, nl, "IFCFACETEDBREPWITHVOIDS") || StepParse.Eq(ibuf, ns, nl, "IFCSHELLBASEDSURFACEMODEL") || StepParse.Eq(ibuf, ns, nl, "IFCFACEBASEDSURFACEMODEL")) continue;
            if (StepParse.Eq(ibuf, ns, nl, "IFCMAPPEDITEM") && StepParse.ReadRef(ibuf, ref ip, ilen) is > 0 and var mapId && this.Read(mapId, depth + 2, out var mbuf, out var mlen)) {
                var mp = 0; StepParse.TryReadEntityName(mbuf, ref mp, mlen, out _, out _); StepParse.ReadRef(mbuf, ref mp, mlen);
                if (StepParse.NextRef(mbuf, ref mp, mlen) is > 0 and var mrep && this.IsRepFaceted(mrep, depth + 3)) continue;
            }
            return false;
        }
        return this._repFacetedCache[repId] = true;
    }

    internal void TessellateShape(int shapeId, Frame3 productFrame, EmitState state) {
        var chosen = this.SelectBodyReps(shapeId, out var sawCurve);
        if (chosen.Count == 0) { state.SawCurveOnly |= sawCurve; return; }
        state.SawBody = true;
        foreach (var rid in chosen) { this.TessellateRep(rid, productFrame, state, 1); if (state.SawUnsupported) return; }
    }

    private void TessellateRep(int repId, Frame3 frame, EmitState state, int depth) {
        if (depth > 32) { state.SawUnsupported = true; state.UnsupportedClass ??= "MAX_DEPTH"; return; }
        if (!this.Read(repId, depth, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 3)) return;
        foreach (var itemId in StepParse.ReadRefList(buf, ref p, len)) { this.TessellateItem(itemId, frame, state, depth + 1); if (state.SawUnsupported) return; }
    }

    private void TessellateItem(int itemId, Frame3 frame, EmitState state, int depth) {
        if (itemId <= 0) return;
        if (depth > 32) { state.SawUnsupported = true; state.UnsupportedClass ??= "MAX_DEPTH"; return; }
        if (!this.Read(itemId, depth, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return;

        if (StepParse.Eq(buf, ns, nl, "IFCPOLYGONALFACESET")) this.TessellatePolygonalFaceSet(buf, ref p, len, frame, state, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCTRIANGULATEDFACESET")) this.TessellateTriangulatedFaceSet(buf, ref p, len, frame, state, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCFACETEDBREP") || StepParse.Eq(buf, ns, nl, "IFCFACETEDBREPWITHVOIDS")) {
            var isVoids = StepParse.Eq(buf, ns, nl, "IFCFACETEDBREPWITHVOIDS"); var start = state.Triangles.Count;
            if (StepParse.ReadRef(buf, ref p, len) is > 0 and var outer) this.TessellateShell(outer, frame, state, depth + 1, true);
            if (!state.SawUnsupported && isVoids && StepParse.Comma(buf, ref p, len))
                foreach (var vid in StepParse.ReadRefList(buf, ref p, len)) { this.TessellateShell(vid, frame, state, depth + 1, true); if (state.SawUnsupported) return; }
            if (!state.SawUnsupported && state.Triangles.Count > start) state.SawSolid = true;
        } else if (StepParse.Eq(buf, ns, nl, "IFCSHELLBASEDSURFACEMODEL") || StepParse.Eq(buf, ns, nl, "IFCFACEBASEDSURFACEMODEL")) {
            foreach (var sid in StepParse.ReadRefList(buf, ref p, len)) { this.TessellateShell(sid, frame, state, depth + 1, false); if (state.SawUnsupported) return; }
        } else if (StepParse.Eq(buf, ns, nl, "IFCMAPPEDITEM")) {
            int mapId = StepParse.ReadRef(buf, ref p, len), targetOpId = StepParse.NextRef(buf, ref p, len);
            if (mapId > 0 && this.Read(mapId, depth + 1, out var mbuf, out var mlen)) {
                var mp = 0; StepParse.TryReadEntityName(mbuf, ref mp, mlen, out _, out _);
                int originId = StepParse.ReadRef(mbuf, ref mp, mlen), mappedRepId = StepParse.NextRef(mbuf, ref mp, mlen);
                var target = targetOpId > 0 ? this.ReadTransformOperator(targetOpId, depth + 2) : Frame3.Identity;
                if (!this.TryReadAxis2Placement3D(originId, depth + 2, out var mapOrigin)) { state.SawUnsupported = true; state.UnsupportedClass ??= "PLACEMENT"; return; }
                var mf = mapOrigin.IsIdentity ? target : target.IsIdentity ? mapOrigin : target.Compose(mapOrigin);
                if (mappedRepId > 0) this.TessellateRep(mappedRepId, frame.IsIdentity ? mf : mf.IsIdentity ? frame : frame.Compose(mf), state, depth + 2);
            }
        } else {
            state.SawUnsupported = true;
            if (StepParse.Eq(buf, ns, nl, "IFCBOOLEANCLIPPINGRESULT") || StepParse.Eq(buf, ns, nl, "IFCBOOLEANRESULT")) state.SawBoolean = true;
            else if (StepParse.Eq(buf, ns, nl, "IFCCOMPOSITECURVE") || StepParse.Eq(buf, ns, nl, "IFCPOLYLINE") || StepParse.Eq(buf, ns, nl, "IFCTRIMMEDCURVE") || StepParse.Eq(buf, ns, nl, "IFCCIRCLE") || StepParse.Eq(buf, ns, nl, "IFCLINE") || StepParse.Eq(buf, ns, nl, "IFCINDEXEDPOLYCURVE") || StepParse.Eq(buf, ns, nl, "IFCCARTESIANPOINT") || StepParse.Eq(buf, ns, nl, "IFCGEOMETRICCURVESET")) state.SawCurveOnly = true;
            state.UnsupportedClass ??= StepParse.ReadUpper(buf, ns, nl);
        }
    }

    private Vec3[] ReadPointList(int id, int depth) {
        if (id <= 0 || !this.Read(id, depth, out var buf, out var len)) return [];
        var p = 0; StepParse.TryReadEntityName(buf, ref p, len, out _, out _);
        if (!StepParse.Consume(buf, ref p, len, (byte)'(')) return [];
        var pts = new List<Vec3>(); var s = this.LengthToFeet;
        while (p < len) {
            StepParse.SkipWs(buf, ref p, len);
            if (p >= len || buf[p] == (byte)')' || !StepParse.Consume(buf, ref p, len, (byte)'(')) break;
            double x = StepParse.ReadDouble(buf, ref p, len), y = StepParse.NextDouble(buf, ref p, len), z = StepParse.NextDouble(buf, ref p, len);
            StepParse.Consume(buf, ref p, len, (byte)')'); StepParse.Comma(buf, ref p, len);
            pts.Add(new(x * s, y * s, z * s));
        }
        return pts.ToArray();
    }

    private static bool ResolveIndex(Vec3[] pts, int[] pnIndex, int oneBased, out Vec3 pt) {
        var idx = pnIndex.Length > 0 ? (oneBased >= 1 && oneBased <= pnIndex.Length ? pnIndex[oneBased - 1] - 1 : -1) : oneBased - 1;
        if ((uint)idx < (uint)pts.Length) { pt = pts[idx]; return true; }
        pt = default; return false;
    }

    private void TessellatePolygonalFaceSet(byte[] buf, ref int p, int len, Frame3 frame, EmitState state, int depth) {
        var coordsId = StepParse.ReadRef(buf, ref p, len);
        var closedFlag = StepParse.NextEnum(buf, ref p, len) == "T";
        if (!StepParse.Comma(buf, ref p, len)) return;
        var faceIds = StepParse.ReadRefList(buf, ref p, len);
        var pnIndex = StepParse.Comma(buf, ref p, len) ? StepParse.ReadIntList(buf, ref p, len) : [];
        var pts = this.ReadPointList(coordsId, depth);
        if (pts.Length == 0 || faceIds.Length == 0) return;
        var start = state.Triangles.Count; var outerBuf = new List<Vec3>(8);
        void ReadLoop(byte[] fbuf, ref int fp, int fend, List<Vec3> dest) {
            dest.Clear(); StepParse.ReadListInto(fbuf, ref fp, fend, false, this._idxScratch);
            foreach (var k in this._idxScratch) if (ResolveIndex(pts, pnIndex, k, out var pt)) dest.Add(pt);
        }
        foreach (var fid in faceIds) {
            if (!this.ReadLeaf(fid, out var fbuf, out var fp, out var fend) || !StepParse.TryReadEntityName(fbuf, ref fp, fend, out var fns, out var fnl)) continue;
            var hasVoids = StepParse.Eq(fbuf, fns, fnl, "IFCINDEXEDPOLYGONALFACEWITHVOIDS");
            if (!hasVoids && !StepParse.Eq(fbuf, fns, fnl, "IFCINDEXEDPOLYGONALFACE")) { state.SawUnsupported = true; state.UnsupportedClass ??= StepParse.ReadUpper(fbuf, fns, fnl); return; }
            ReadLoop(fbuf, ref fp, fend, outerBuf);
            List<IReadOnlyList<Vec3>>? holes = null;
            if (hasVoids && StepParse.Comma(fbuf, ref fp, fend) && StepParse.Consume(fbuf, ref fp, fend, (byte)'(')) {
                holes = [];
                while (fp < fend) { StepParse.SkipWs(fbuf, ref fp, fend); if (fp >= fend || fbuf[fp] == (byte)')') break; var hole = new List<Vec3>(8); ReadLoop(fbuf, ref fp, fend, hole); if (hole.Count >= 3) holes.Add(hole); StepParse.Comma(fbuf, ref fp, fend); }
            }
            if (!IfcMath.TriangulateFace3D(outerBuf, holes, state.Triangles, frame)) { state.SawUnsupported = true; state.UnsupportedClass ??= "NON_SIMPLE_FACE"; return; }
        }
        var count = state.Triangles.Count - start;
        if (count > 0 && !state.SawSolid && (closedFlag || IfcMath.IsClosedBody(state.Triangles, start, count))) state.SawSolid = true;
    }

    private void TessellateTriangulatedFaceSet(byte[] buf, ref int p, int len, Frame3 frame, EmitState state, int depth) {
        var coordsId = StepParse.ReadRef(buf, ref p, len);
        if (!StepParse.Comma(buf, ref p, len)) return;
        StepParse.SkipValue(buf, ref p, len);
        var closedFlag = StepParse.NextEnum(buf, ref p, len) == "T";
        if (!StepParse.Comma(buf, ref p, len)) return;
        var idxStart = p; StepParse.SkipValue(buf, ref p, len); var idxEnd = p;
        var pnIndex = StepParse.Comma(buf, ref p, len) ? StepParse.ReadIntList(buf, ref p, len) : [];
        var pts = this.ReadPointList(coordsId, depth);
        if (pts.Length == 0) return;
        var start = state.Triangles.Count; int cp = idxStart; var flip = frame.Reflected;
        if (!StepParse.Consume(buf, ref cp, idxEnd, (byte)'(')) return;
        while (cp < idxEnd) {
            StepParse.SkipWs(buf, ref cp, idxEnd);
            if (cp >= idxEnd || buf[cp] == (byte)')' || !StepParse.Consume(buf, ref cp, idxEnd, (byte)'(')) break;
            int i0 = StepParse.ReadInt(buf, ref cp, idxEnd), i1 = StepParse.Comma(buf, ref cp, idxEnd) ? StepParse.ReadInt(buf, ref cp, idxEnd) : 0, i2 = StepParse.Comma(buf, ref cp, idxEnd) ? StepParse.ReadInt(buf, ref cp, idxEnd) : 0;
            StepParse.Consume(buf, ref cp, idxEnd, (byte)')'); StepParse.Comma(buf, ref cp, idxEnd);
            if (ResolveIndex(pts, pnIndex, i0, out var a) && ResolveIndex(pts, pnIndex, i1, out var b) && ResolveIndex(pts, pnIndex, i2, out var c)) IfcMath.EmitTri(state.Triangles, a, b, c, frame, flip);
        }
        var count = state.Triangles.Count - start;
        if (count > 0 && !state.SawSolid && (closedFlag || IfcMath.IsClosedBody(state.Triangles, start, count))) state.SawSolid = true;
    }

    private void TessellateShell(int shellId, Frame3 frame, EmitState state, int depth, bool expectClosed) {
        if (shellId <= 0 || !this.Read(shellId, depth, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return;
        var isClosedShell = expectClosed || StepParse.Eq(buf, ns, nl, "IFCCLOSEDSHELL");
        if (!isClosedShell && !StepParse.Eq(buf, ns, nl, "IFCOPENSHELL") && !StepParse.Eq(buf, ns, nl, "IFCCONNECTEDFACESET")) { state.SawUnsupported = true; state.UnsupportedClass ??= StepParse.ReadUpper(buf, ns, nl); return; }
        var start = state.Triangles.Count;
        foreach (var fid in StepParse.ReadRefList(buf, ref p, len)) { this.TessellateBrepFace(fid, frame, state); if (state.SawUnsupported) return; }
        var count = state.Triangles.Count - start;
        if (count > 0 && !state.SawSolid && (isClosedShell || IfcMath.IsClosedBody(state.Triangles, start, count))) state.SawSolid = true;
    }

    private void TessellateBrepFace(int faceId, Frame3 frame, EmitState state) {
        if (!this.ReadLeaf(faceId, out var buf, out var p, out var end) || !StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) return;
        if (!StepParse.Eq(buf, ns, nl, "IFCFACE")) { state.SawUnsupported = true; state.UnsupportedClass ??= StepParse.ReadUpper(buf, ns, nl); return; }
        StepParse.ReadListInto(buf, ref p, end, true, this._boundScratch);
        var boundCount = this._boundScratch.Count;
        if (boundCount == 0) return;
        List<Vec3>? outer = null; List<IReadOnlyList<Vec3>>? holes = null; List<List<Vec3>>? untyped = null;
        for (var bi = 0; bi < boundCount; bi++) {
            if (!this.ReadLeaf(this._boundScratch[bi], out var bbuf, out var bp, out var bend) || !StepParse.TryReadEntityName(bbuf, ref bp, bend, out var bns, out var bnl)) continue;
            var isOuter = StepParse.Eq(bbuf, bns, bnl, "IFCFACEOUTERBOUND");
            var loopId = StepParse.ReadRef(bbuf, ref bp, bend);
            var orient = StepParse.NextEnum(bbuf, ref bp, bend) != "F";
            var pts = this.ReadPolyLoop(loopId, state);
            if (state.SawUnsupported) return;
            if (pts.Count < 3) continue;
            if (!orient) pts.Reverse();
            if ((isOuter && outer is null) || boundCount == 1) outer = pts;
            else if (outer is not null) (holes ??= []).Add(pts);
            else (untyped ??= []).Add(pts);
        }
        if (outer is null && untyped is { Count: > 0 }) {
            var best = Enumerable.Range(0, untyped.Count).OrderByDescending(i => IfcMath.NewellNormal(untyped[i]).Length).First();
            outer = untyped[best]; for (var i = 0; i < untyped.Count; i++) if (i != best) (holes ??= []).Add(untyped[i]);
        } else if (untyped is { Count: > 0 }) (holes ??= []).AddRange(untyped);
        if (outer is not null && !IfcMath.TriangulateFace3D(outer, holes, state.Triangles, frame)) { state.SawUnsupported = true; state.UnsupportedClass ??= "NON_SIMPLE_FACE"; }
    }

    private List<Vec3> ReadPolyLoop(int loopId, EmitState state) {
        if (loopId <= 0 || !this.ReadLeaf(loopId, out var buf, out var p, out var end) || !StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) return [];
        if (!StepParse.Eq(buf, ns, nl, "IFCPOLYLOOP")) { state.SawUnsupported = true; state.UnsupportedClass ??= StepParse.ReadUpper(buf, ns, nl); return []; }
        StepParse.ReadListInto(buf, ref p, end, true, this._loopScratch);
        var pts = new List<Vec3>(this._loopScratch.Count);
        for (var i = 0; i < this._loopScratch.Count; i++) pts.Add(this.ReadPoint3(this._loopScratch[i]));
        return pts;
    }
}
