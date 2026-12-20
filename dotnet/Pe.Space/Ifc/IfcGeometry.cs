namespace Pe.Space.Ifc;

/// <summary>Evaluates IFC units, placements, 2D curves/profiles, and 3D representation items in feet.</summary>
internal sealed class IfcGeometry {
    private const double MetresPerFoot = 0.3048;

    private readonly StepFile _file;
    private readonly Dictionary<int, Frame3> _placementCache = [], _axis3Cache = [];
    private readonly List<byte[]> _scratchPool = [];
    private readonly List<int> _boundScratch = new(8), _loopScratch = new(16), _idxScratch = new(16);
    private byte[] _leafFallback = new byte[4096];

    internal double LengthToFeet { get; }
    internal double AngleToRadians { get; }

    internal IfcGeometry(StepFile file) {
        this._file = file;
        (this.LengthToFeet, this.AngleToRadians) = this.ResolveUnits();
    }

    private bool Read(int id, int depth, out byte[] buf, out int len) {
        while (this._scratchPool.Count <= depth) this._scratchPool.Add(new byte[4096]);
        buf = this._scratchPool[depth];
        var ok = this._file.TryReadRecord(id, ref buf, out len);
        this._scratchPool[depth] = buf;
        return ok;
    }

    private bool ReadLeaf(int id, out byte[] buf, out int start, out int end) =>
        this._file.TryReadLeaf(id, ref this._leafFallback, out buf, out start, out end);

    private (double LengthToFeet, double AngleToRadians) ResolveUnits() {
        var unitAssignId = 0;
        if (this._file.ProjectIds.Count > 0 && this.Read(this._file.ProjectIds[0], 0, out var buf, out var len)) {
            var p = 0;
            if (StepParse.TryReadEntityName(buf, ref p, len, out _, out _) && StepParse.SkipArgs(buf, ref p, len, 8))
                unitAssignId = StepParse.ReadRef(buf, ref p, len);
        }
        if (unitAssignId == 0 && this._file.UnitAssignmentIds.Count > 0) unitAssignId = this._file.UnitAssignmentIds[0];

        double lengthToFeet = 1.0 / MetresPerFoot, angleToRadians = 1.0;
        if (unitAssignId == 0 || !this.Read(unitAssignId, 0, out var ubuf, out var ulen)) return (lengthToFeet, angleToRadians);
        var up = 0; StepParse.TryReadEntityName(ubuf, ref up, ulen, out _, out _);
        foreach (var uid in StepParse.ReadRefList(ubuf, ref up, ulen)) {
            if (!this.TryReadUnit(uid, 1, out var kind, out var factor) || factor <= 0) continue;
            if (kind == "LENGTHUNIT")
                lengthToFeet = Math.Abs(factor - MetresPerFoot) < 1e-12 ? 1.0 : Math.Abs(factor - 0.0254) < 1e-12 ? 1.0 / 12.0 : factor / MetresPerFoot;
            else if (kind == "PLANEANGLEUNIT") angleToRadians = factor;
        }
        return (lengthToFeet, angleToRadians);
    }

    private bool TryReadUnit(int id, int depth, out string unitType, out double toSi) {
        unitType = ""; toSi = 0;
        if (depth > 8 || !this.Read(id, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl) || !StepParse.SkipArgs(buf, ref p, len, 1)) return false;
        unitType = StepParse.ReadEnum(buf, ref p, len) ?? ""; StepParse.Comma(buf, ref p, len);
        if (StepParse.Eq(buf, ns, nl, "IFCSIUNIT")) {
            var prefix = StepParse.ReadEnum(buf, ref p, len);
            var name = StepParse.NextEnum(buf, ref p, len);
            var scale = prefix switch { "MILLI" => 1e-3, "CENTI" => 1e-2, "DECI" => 1e-1, "KILO" => 1e3, "MICRO" => 1e-6, "NANO" => 1e-9, "MEGA" => 1e6, "GIGA" => 1e9, "HECTO" => 1e2, "DECA" => 1e1, _ => 1.0 };
            toSi = name is "METRE" or "RADIAN" ? scale : 0;
            return toSi > 0;
        }
        if (StepParse.Eq(buf, ns, nl, "IFCCONVERSIONBASEDUNIT")) {
            var unitName = StepParse.ReadString(buf, ref p, len);
            var convRef = StepParse.NextRef(buf, ref p, len);
            if (convRef > 0 && this.Read(convRef, depth + 1, out var mbuf, out var mlen)) {
                var mp = 0; StepParse.TryReadEntityName(mbuf, ref mp, mlen, out _, out _);
                var val = StepParse.ReadDouble(mbuf, ref mp, mlen);
                if (val > 0 && StepParse.NextRef(mbuf, ref mp, mlen) is > 0 and var baseId && this.TryReadUnit(baseId, depth + 2, out _, out var baseToSi)) {
                    toSi = val * baseToSi; return true;
                }
            }
            toSi = unitName?.ToUpperInvariant() switch { "FOOT" or "FEET" => MetresPerFoot, "INCH" or "INCHES" => 0.0254, "DEGREE" or "DEGREES" => Math.PI / 180.0, _ => 0 };
            return toSi > 0;
        }
        return false;
    }

    internal Frame3 ReadPlacement(int placementId, int depth = 0) {
        if (placementId <= 0 || depth > 64) return Frame3.Identity;
        if (this._placementCache.TryGetValue(placementId, out var cached)) return cached;
        if (!this.Read(placementId, depth, out var buf, out var len)) return Frame3.Identity;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl) || !StepParse.Eq(buf, ns, nl, "IFCLOCALPLACEMENT")) return Frame3.Identity;
        int parentId = StepParse.ReadRef(buf, ref p, len), relId = StepParse.NextRef(buf, ref p, len);
        var parent = parentId > 0 ? this.ReadPlacement(parentId, depth + 1) : Frame3.Identity;
        var local = relId > 0 ? this.ReadAxis2Placement3D(relId, depth + 1) : Frame3.Identity;
        return this._placementCache[placementId] = parent.IsIdentity ? local : local.IsIdentity ? parent : parent.Compose(local);
    }

    internal Frame3 ReadAxis2Placement3D(int id, int depth) {
        if (id <= 0) return Frame3.Identity;
        if (this._axis3Cache.TryGetValue(id, out var cached)) return cached;
        if (!this.Read(id, depth, out var buf, out var len)) return Frame3.Identity;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return Frame3.Identity;
        var locId = StepParse.ReadRef(buf, ref p, len);
        var loc = locId > 0 ? this.ReadPoint3(locId) : default;
        if (StepParse.Eq(buf, ns, nl, "IFCAXIS2PLACEMENT2D")) {
            var rx = StepParse.NextRef(buf, ref p, len) is > 0 and var rId ? this.ReadDir2(rId) : new Vec2(1, 0);
            return this._axis3Cache[id] = new Frame3(loc, new(rx.X, rx.Y, 0), new(-rx.Y, rx.X, 0), Vec3.UnitZ);
        }
        int axisId = StepParse.NextRef(buf, ref p, len), refId = StepParse.NextRef(buf, ref p, len);
        var z = axisId > 0 ? this.ReadDir3(axisId) : Vec3.UnitZ;
        var x = FirstProj(z, refId > 0 ? this.ReadDir3(refId) : Vec3.UnitX);
        return this._axis3Cache[id] = new Frame3(loc, x, z.Cross(x), z);
    }

    private (Vec2 Origin, Vec2 X, Vec2 Y) ReadAxis2Placement2D(int id, int depth) {
        if (id <= 0 || !this.Read(id, depth, out var buf, out var len)) return (default, new(1, 0), new(0, 1));
        var p = 0; StepParse.TryReadEntityName(buf, ref p, len, out _, out _);
        int locId = StepParse.ReadRef(buf, ref p, len), refId = StepParse.NextRef(buf, ref p, len);
        var x = refId > 0 ? this.ReadDir2(refId) : new Vec2(1, 0);
        return (locId > 0 ? this.ReadPoint2(locId) : default, x, new(-x.Y, x.X));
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
            var u2 = new Vec2(-u1.Y, u1.X); if (a2Id > 0 && this.ReadDir2(a2Id).Dot(u2) < 0) u2 = new(-u2.X, -u2.Y);
            return new(origin, new Vec3(u1.X, u1.Y, 0) * s1, new Vec3(u2.X, u2.Y, 0) * s2, Vec3.UnitZ);
        }
        var a3Id = StepParse.NextRef(buf, ref p, len);
        double s2_3 = isNonUniform && StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? s1 : s1;
        double s3_3 = isNonUniform && StepParse.Comma(buf, ref p, len) ? StepParse.ReadNullableDouble(buf, ref p, len) ?? s1 : s1;
        // IFC4 IfcBaseAxis(3) / IfcSecondProjAxis: Axis3 defaults to +Z, Axis1 to +X (proj perp to Z), Axis2 to +Y (proj perp to Z,X).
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
        if (!StepParse.Consume(buf, ref p, end, (byte)'(')) return default;
        return new(StepParse.ReadDouble(buf, ref p, end) * scale, StepParse.NextDouble(buf, ref p, end) * scale, StepParse.NextDouble(buf, ref p, end) * scale);
    }

    private Vec3 ReadPoint3(int id) => this.ReadTriple(id, this.LengthToFeet);
    private Vec2 ReadPoint2(int id) { var v = this.ReadTriple(id, this.LengthToFeet); return new(v.X, v.Y); }
    private Vec3 ReadDir3(int id) { var v = this.ReadTriple(id, 1.0); return v.Length > 1e-12 ? v.Normalized() : Vec3.UnitZ; }
    private Vec2 ReadDir2(int id) { var v = this.ReadTriple(id, 1.0); var l = Math.Sqrt(v.X * v.X + v.Y * v.Y); return l > 1e-12 ? new(v.X / l, v.Y / l) : new(1, 0); }

    internal sealed class EmitState {
        internal readonly List<Triangle3> Triangles = [];
        internal bool HasGeneralBoolean, SawBody, SawCurveOnly, SawUnsupported;
        internal string? UnsupportedClass;
    }

    internal void TessellateShape(int shapeId, Frame3 productFrame, EmitState state) {
        if (!this.Read(shapeId, 0, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 2)) return;
        List<int> bodyReps = [], fallbackReps = []; var sawCurve = false;
        foreach (var rid in StepParse.ReadRefList(buf, ref p, len)) {
            if (!this.ReadLeaf(rid, out var rbuf, out var rp, out var rend)) continue;
            if (!StepParse.TryReadEntityName(rbuf, ref rp, rend, out var ns, out var nl) || !StepParse.Eq(rbuf, ns, nl, "IFCSHAPEREPRESENTATION")) continue;
            StepParse.SkipArgs(rbuf, ref rp, rend, 1);
            var ident = StepParse.ReadString(rbuf, ref rp, rend) ?? ""; StepParse.Comma(rbuf, ref rp, rend);
            var repType = StepParse.ReadString(rbuf, ref rp, rend) ?? "";
            var isCurve = repType.IndexOf("Curve", StringComparison.OrdinalIgnoreCase) >= 0
                || ident.Equals("Axis", StringComparison.OrdinalIgnoreCase) || ident.Equals("FootPrint", StringComparison.OrdinalIgnoreCase) || ident.Equals("Annotation", StringComparison.OrdinalIgnoreCase);
            if (isCurve || ident.Equals("Box", StringComparison.OrdinalIgnoreCase) || ident.Equals("Reference", StringComparison.OrdinalIgnoreCase)
                || ident.Equals("Profile", StringComparison.OrdinalIgnoreCase) || ident.Equals("SurveyPoints", StringComparison.OrdinalIgnoreCase)
                || ident.Equals("CoG", StringComparison.OrdinalIgnoreCase) || repType.Equals("BoundingBox", StringComparison.OrdinalIgnoreCase)
                || repType.Equals("Point", StringComparison.OrdinalIgnoreCase) || repType.Equals("PointCloud", StringComparison.OrdinalIgnoreCase)
                || repType.Equals("Annotation2D", StringComparison.OrdinalIgnoreCase)) { if (isCurve) sawCurve = true; continue; }
            if (ident.Equals("Body", StringComparison.OrdinalIgnoreCase) || ident.Length == 0) bodyReps.Add(rid);
            else fallbackReps.Add(rid);
        }
        var chosen = bodyReps.Count > 0 ? bodyReps : fallbackReps;
        if (chosen.Count == 0) { state.SawCurveOnly = sawCurve; return; }
        state.SawBody = true;
        foreach (var rid in chosen) this.TessellateRepresentation(rid, productFrame, state, 1);
    }

    private void TessellateRepresentation(int repId, Frame3 frame, EmitState state, int depth) {
        if (depth > 32 || !this.Read(repId, depth, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 3)) return;
        foreach (var itemId in StepParse.ReadRefList(buf, ref p, len)) this.TessellateItem(itemId, frame, state, depth + 1);
    }

    private void TessellateItem(int itemId, Frame3 frame, EmitState state, int depth) {
        if (itemId <= 0 || depth > 32 || !this.Read(itemId, depth, out var buf, out var len)) return;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return;

        if (StepParse.Eq(buf, ns, nl, "IFCPOLYGONALFACESET")) this.TessellatePolygonalFaceSet(buf, ref p, len, frame, state.Triangles, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCSHELLBASEDSURFACEMODEL") || StepParse.Eq(buf, ns, nl, "IFCFACEBASEDSURFACEMODEL"))
            foreach (var sid in StepParse.ReadRefList(buf, ref p, len)) this.TessellateShell(sid, frame, state.Triangles, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCFACETEDBREP") || StepParse.Eq(buf, ns, nl, "IFCFACETEDBREPWITHVOIDS")) {
            if (StepParse.ReadRef(buf, ref p, len) is > 0 and var outer) this.TessellateShell(outer, frame, state.Triangles, depth + 1);
            if (StepParse.Eq(buf, ns, nl, "IFCFACETEDBREPWITHVOIDS") && StepParse.Comma(buf, ref p, len))
                foreach (var vid in StepParse.ReadRefList(buf, ref p, len)) this.TessellateShell(vid, frame, state.Triangles, depth + 1);
        } else if (StepParse.Eq(buf, ns, nl, "IFCTRIANGULATEDFACESET")) this.TessellateTriangulatedFaceSet(buf, ref p, len, frame, state.Triangles, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCEXTRUDEDAREASOLID")) this.TessellateExtrudedAreaSolid(buf, ref p, len, frame, state.Triangles, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCMAPPEDITEM"))
            this.TessellateMappedItem(StepParse.ReadRef(buf, ref p, len), StepParse.NextRef(buf, ref p, len), frame, state, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCBOOLEANCLIPPINGRESULT") || StepParse.Eq(buf, ns, nl, "IFCBOOLEANRESULT"))
            this.TessellateBooleanChain(itemId, frame, state, depth);
        else if (StepParse.Eq(buf, ns, nl, "IFCGEOMETRICSET") || StepParse.Eq(buf, ns, nl, "IFCGEOMETRICCURVESET"))
            foreach (var eid in StepParse.ReadRefList(buf, ref p, len)) this.TessellateItem(eid, frame, state, depth + 1);
        else if (StepParse.Eq(buf, ns, nl, "IFCCOMPOSITECURVE") || StepParse.Eq(buf, ns, nl, "IFCPOLYLINE") || StepParse.Eq(buf, ns, nl, "IFCTRIMMEDCURVE")
                 || StepParse.Eq(buf, ns, nl, "IFCCIRCLE") || StepParse.Eq(buf, ns, nl, "IFCLINE") || StepParse.Eq(buf, ns, nl, "IFCINDEXEDPOLYCURVE")
                 || StepParse.Eq(buf, ns, nl, "IFCCARTESIANPOINT")) state.SawCurveOnly = true;
        else { state.SawUnsupported = true; state.UnsupportedClass ??= StepParse.ReadUpper(buf, ns, nl); }
    }

    private void TessellateMappedItem(int mapId, int targetOpId, Frame3 frame, EmitState state, int depth) {
        if (mapId <= 0 || !this.Read(mapId, depth, out var buf, out var len)) return;
        var p = 0; StepParse.TryReadEntityName(buf, ref p, len, out _, out _);
        int originId = StepParse.ReadRef(buf, ref p, len), mappedRepId = StepParse.NextRef(buf, ref p, len);
        var target = targetOpId > 0 ? this.ReadTransformOperator(targetOpId, depth + 1) : Frame3.Identity;
        var mapOrigin = originId > 0 ? this.ReadAxis2Placement3D(originId, depth + 1) : Frame3.Identity;
        var mapFrame = mapOrigin.IsIdentity ? target : target.IsIdentity ? mapOrigin : target.Compose(mapOrigin);
        var combined = frame.IsIdentity ? mapFrame : mapFrame.IsIdentity ? frame : frame.Compose(mapFrame);
        if (mappedRepId > 0) this.TessellateRepresentation(mappedRepId, combined, state, depth + 1);
    }

    private void TessellateBooleanChain(int rootId, Frame3 frame, EmitState state, int depth) {
        List<int> clips = [], unions = []; int cur = rootId, guard = 512;
        while (cur > 0 && guard-- > 0 && this.ReadLeaf(cur, out var buf, out var p, out var end)) {
            if (!StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) break;
            if (!StepParse.Eq(buf, ns, nl, "IFCBOOLEANCLIPPINGRESULT") && !StepParse.Eq(buf, ns, nl, "IFCBOOLEANRESULT")) break;
            var op = StepParse.ReadEnum(buf, ref p, end) ?? "";
            int first = StepParse.NextRef(buf, ref p, end), second = StepParse.NextRef(buf, ref p, end);
            if (op == "DIFFERENCE" && this.IsHalfSpace(second)) clips.Add(second);
            else { state.HasGeneralBoolean = true; if (op == "UNION" && second > 0) unions.Add(second); }
            cur = first;
        }
        if (clips.Count == 0) {
            if (cur > 0) this.TessellateItem(cur, frame, state, depth + 1);
            foreach (var u in unions) this.TessellateItem(u, frame, state, depth + 1);
            return;
        }
        var local = new EmitState();
        if (cur > 0) this.TessellateItem(cur, Frame3.Identity, local, depth + 1);
        foreach (var u in unions) this.TessellateItem(u, Frame3.Identity, local, depth + 1);
        if (local.HasGeneralBoolean) state.HasGeneralBoolean = true;
        if (local.SawUnsupported) { state.SawUnsupported = true; state.UnsupportedClass ??= local.UnsupportedClass; }
        var tris = local.Triangles;
        for (var i = clips.Count - 1; i >= 0 && tris.Count > 0; i--)
            if (this.TryReadHalfSpace(clips[i], depth + 1, out var po, out var kn, out var bf, out var bp))
                tris = bp is { Count: >= 3 } ? ClipWithPolygonalBoundary(tris, po, kn, bf, bp) : IfcMath.ClipMeshByHalfSpace(tris, po, kn);
        var flip = frame.Reflected;
        foreach (var t in tris) IfcMath.EmitTri(state.Triangles, t.A, t.B, t.C, frame, flip);
    }

    private bool IsHalfSpace(int id) =>
        id > 0 && this.ReadLeaf(id, out var buf, out var p, out var end)
        && StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)
        && (StepParse.Eq(buf, ns, nl, "IFCHALFSPACESOLID") || StepParse.Eq(buf, ns, nl, "IFCPOLYGONALBOUNDEDHALFSPACE"));

    private static List<Triangle3> ClipWithPolygonalBoundary(List<Triangle3> tris, Vec3 planeOrigin, Vec3 keepNormal, Frame3 boundFrame, List<Vec2> boundPoly) {
        var clean = IfcMath.CleanLoop2D(boundPoly);
        if (clean.Count < 3) return IfcMath.ClipMeshByHalfSpace(tris, planeOrigin, keepNormal);
        if (IfcMath.SignedArea2D(clean) < 0) clean.Reverse();
        if (!IfcMath.IsConvex2D(clean)) return IfcMath.ClipMeshByHalfSpace(tris, planeOrigin, keepNormal);

        List<Triangle3> inside = tris, outside = [];
        for (var i = 0; i < clean.Count && inside.Count > 0; i++) {
            Vec2 a2 = clean[i], b2 = clean[(i + 1) % clean.Count], e2 = b2 - a2;
            var eLen = Math.Sqrt(e2.LengthSq); if (eLen < 1e-12) continue;
            var nextIn = new List<Triangle3>(inside.Count);
            IfcMath.SplitByPlane(inside, boundFrame.Point(new(a2.X, a2.Y, 0)), boundFrame.Vector(new(-e2.Y / eLen, e2.X / eLen, 0)).Normalized(), nextIn, outside, null);
            inside = nextIn;
        }
        outside.AddRange(IfcMath.ClipMeshByHalfSpace(inside, planeOrigin, keepNormal));
        return outside;
    }

    private bool TryReadHalfSpace(int id, int depth, out Vec3 planeOrigin, out Vec3 keepNormal, out Frame3 boundFrame, out List<Vec2>? boundPoly) {
        planeOrigin = default; keepNormal = Vec3.UnitZ; boundFrame = Frame3.Identity; boundPoly = null;
        if (id <= 0 || !this.Read(id, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return false;
        var isPoly = StepParse.Eq(buf, ns, nl, "IFCPOLYGONALBOUNDEDHALFSPACE");
        if (!isPoly && !StepParse.Eq(buf, ns, nl, "IFCHALFSPACESOLID")) return false;
        var surfId = StepParse.ReadRef(buf, ref p, len);
        var agree = StepParse.NextEnum(buf, ref p, len) == "T";
        int boundPosId = isPoly ? StepParse.NextRef(buf, ref p, len) : 0, boundCurveId = isPoly ? StepParse.NextRef(buf, ref p, len) : 0;
        if (surfId <= 0 || !this.ReadLeaf(surfId, out var sbuf, out var sp, out var send)
            || !StepParse.TryReadEntityName(sbuf, ref sp, send, out var sns, out var snl) || !StepParse.Eq(sbuf, sns, snl, "IFCPLANE")) return false;
        var planeFrame = this.ReadAxis2Placement3D(StepParse.ReadRef(sbuf, ref sp, send), depth + 1);
        planeOrigin = planeFrame.Origin; keepNormal = agree ? planeFrame.Z : planeFrame.Z * -1.0;
        if (isPoly && boundCurveId > 0) {
            boundFrame = boundPosId > 0 ? this.ReadAxis2Placement3D(boundPosId, depth + 1) : Frame3.Identity;
            boundPoly = this.ReadCurve2D(boundCurveId, depth + 1);
        }
        return true;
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

    private void TessellatePolygonalFaceSet(byte[] buf, ref int p, int len, Frame3 frame, List<Triangle3> sink, int depth) {
        var coordsId = StepParse.ReadRef(buf, ref p, len); StepParse.Comma(buf, ref p, len); StepParse.SkipArgs(buf, ref p, len, 1);
        var faceIds = StepParse.ReadRefList(buf, ref p, len);
        var pnIndex = StepParse.Comma(buf, ref p, len) ? StepParse.ReadIntList(buf, ref p, len) : [];
        var pts = this.ReadPointList(coordsId, depth);
        if (pts.Length == 0 || faceIds.Length == 0) return;

        var outerBuf = new List<Vec3>(8);
        void ReadLoop(byte[] fbuf, ref int fp, int fend, List<Vec3> dest) {
            dest.Clear(); StepParse.ReadListInto(fbuf, ref fp, fend, false, this._idxScratch);
            foreach (var k in this._idxScratch) if (ResolveIndex(pts, pnIndex, k, out var pt)) dest.Add(pt);
        }
        foreach (var fid in faceIds) {
            if (!this.ReadLeaf(fid, out var fbuf, out var fp, out var fend) || !StepParse.TryReadEntityName(fbuf, ref fp, fend, out var fns, out var fnl)) continue;
            var hasVoids = StepParse.Eq(fbuf, fns, fnl, "IFCINDEXEDPOLYGONALFACEWITHVOIDS");
            ReadLoop(fbuf, ref fp, fend, outerBuf);
            List<IReadOnlyList<Vec3>>? holes = null;
            if (hasVoids && StepParse.Comma(fbuf, ref fp, fend) && StepParse.Consume(fbuf, ref fp, fend, (byte)'(')) {
                holes = [];
                while (fp < fend) {
                    StepParse.SkipWs(fbuf, ref fp, fend); if (fp >= fend || fbuf[fp] == (byte)')') break;
                    var hole = new List<Vec3>(8); ReadLoop(fbuf, ref fp, fend, hole);
                    if (hole.Count >= 3) holes.Add(hole);
                    StepParse.Comma(fbuf, ref fp, fend);
                }
            }
            IfcMath.TriangulateFace3D(outerBuf, holes, sink, frame);
        }
    }

    private void TessellateTriangulatedFaceSet(byte[] buf, ref int p, int len, Frame3 frame, List<Triangle3> sink, int depth) {
        var coordsId = StepParse.ReadRef(buf, ref p, len); StepParse.Comma(buf, ref p, len); StepParse.SkipArgs(buf, ref p, len, 2);
        var idxStart = p; StepParse.SkipValue(buf, ref p, len); var idxEnd = p;
        var pnIndex = StepParse.Comma(buf, ref p, len) ? StepParse.ReadIntList(buf, ref p, len) : [];
        var idxCopy = new byte[idxEnd - idxStart]; Buffer.BlockCopy(buf, idxStart, idxCopy, 0, idxCopy.Length);
        var pts = this.ReadPointList(coordsId, depth);
        if (pts.Length == 0) return;

        int cp = 0; var flip = frame.Reflected;
        if (!StepParse.Consume(idxCopy, ref cp, idxCopy.Length, (byte)'(')) return;
        while (cp < idxCopy.Length) {
            StepParse.SkipWs(idxCopy, ref cp, idxCopy.Length);
            if (cp >= idxCopy.Length || idxCopy[cp] == (byte)')' || !StepParse.Consume(idxCopy, ref cp, idxCopy.Length, (byte)'(')) break;
            int i0 = StepParse.ReadInt(idxCopy, ref cp, idxCopy.Length), i1 = StepParse.Comma(idxCopy, ref cp, idxCopy.Length) ? StepParse.ReadInt(idxCopy, ref cp, idxCopy.Length) : 0, i2 = StepParse.Comma(idxCopy, ref cp, idxCopy.Length) ? StepParse.ReadInt(idxCopy, ref cp, idxCopy.Length) : 0;
            StepParse.Consume(idxCopy, ref cp, idxCopy.Length, (byte)')'); StepParse.Comma(idxCopy, ref cp, idxCopy.Length);
            if (ResolveIndex(pts, pnIndex, i0, out var a) && ResolveIndex(pts, pnIndex, i1, out var b) && ResolveIndex(pts, pnIndex, i2, out var c))
                IfcMath.EmitTri(sink, a, b, c, frame, flip);
        }
    }

    private void TessellateShell(int shellId, Frame3 frame, List<Triangle3> sink, int depth) {
        if (shellId <= 0 || !this.Read(shellId, depth, out var buf, out var len)) return;
        var p = 0; StepParse.TryReadEntityName(buf, ref p, len, out _, out _);
        foreach (var fid in StepParse.ReadRefList(buf, ref p, len)) this.TessellateBrepFace(fid, frame, sink);
    }

    private void TessellateBrepFace(int faceId, Frame3 frame, List<Triangle3> sink) {
        if (!this.ReadLeaf(faceId, out var buf, out var p, out var end)) return;
        StepParse.TryReadEntityName(buf, ref p, end, out _, out _);
        StepParse.ReadListInto(buf, ref p, end, true, this._boundScratch);
        var boundCount = this._boundScratch.Count;
        if (boundCount == 0) return;

        List<Vec3>? outer = null; List<IReadOnlyList<Vec3>>? holes = null; List<List<Vec3>>? untyped = null;
        for (var bi = 0; bi < boundCount; bi++) {
            if (!this.ReadLeaf(this._boundScratch[bi], out var bbuf, out var bp, out var bend) || !StepParse.TryReadEntityName(bbuf, ref bp, bend, out var bns, out var bnl)) continue;
            var isOuter = StepParse.Eq(bbuf, bns, bnl, "IFCFACEOUTERBOUND");
            var loopId = StepParse.ReadRef(bbuf, ref bp, bend);
            var orient = StepParse.NextEnum(bbuf, ref bp, bend) != "F";
            var pts = this.ReadPolyLoop(loopId);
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
        if (outer is not null) IfcMath.TriangulateFace3D(outer, holes, sink, frame);
    }

    private List<Vec3> ReadPolyLoop(int loopId) {
        if (loopId <= 0 || !this.ReadLeaf(loopId, out var buf, out var p, out var end)) return [];
        StepParse.TryReadEntityName(buf, ref p, end, out _, out _);
        StepParse.ReadListInto(buf, ref p, end, true, this._loopScratch);
        var pts = new List<Vec3>(this._loopScratch.Count);
        for (var i = 0; i < this._loopScratch.Count; i++) pts.Add(this.ReadPoint3(this._loopScratch[i]));
        return pts;
    }

    private void TessellateExtrudedAreaSolid(byte[] buf, ref int p, int len, Frame3 frame, List<Triangle3> sink, int depth) {
        int profileId = StepParse.ReadRef(buf, ref p, len), posId = StepParse.NextRef(buf, ref p, len), dirId = StepParse.NextRef(buf, ref p, len);
        var depthVal = StepParse.NextDouble(buf, ref p, len) * this.LengthToFeet;
        if (profileId <= 0 || Math.Abs(depthVal) < 1e-12) return;

        var solidPos = posId > 0 ? this.ReadAxis2Placement3D(posId, depth) : Frame3.Identity;
        var extrude = (dirId > 0 ? this.ReadDir3(dirId) : Vec3.UnitZ) * depthVal;
        if (!this.TryReadProfile(profileId, depth, out var outer, out var holes)) return;
        outer = IfcMath.CleanLoop2D(outer);
        if (outer.Count < 3) return;
        if (IfcMath.SignedArea2D(outer) < 0) outer.Reverse();

        List<IReadOnlyList<Vec2>>? cleanHoles = null;
        if (holes is { Count: > 0 }) {
            cleanHoles = new(holes.Count);
            foreach (var h in holes) { var ch = IfcMath.CleanLoop2D(h); if (ch.Count >= 3) { if (IfcMath.SignedArea2D(ch) > 0) ch.Reverse(); cleanHoles.Add(ch); } }
        }
        var combined = frame.IsIdentity ? solidPos : solidPos.IsIdentity ? frame : frame.Compose(solidPos);
        var flip = combined.Reflected ^ (extrude.Z < 0);

        var capIdx = IfcMath.Triangulate2DWithHoles(outer, cleanHoles, out var capPts);
        for (var i = 0; i + 2 < capIdx.Count; i += 3) {
            Vec2 a2 = capPts[capIdx[i]], b2 = capPts[capIdx[i + 1]], c2 = capPts[capIdx[i + 2]];
            Vec3 a0 = new(a2.X, a2.Y, 0), b0 = new(b2.X, b2.Y, 0), c0 = new(c2.X, c2.Y, 0);
            IfcMath.EmitTri(sink, a0, c0, b0, combined, flip);
            IfcMath.EmitTri(sink, a0 + extrude, b0 + extrude, c0 + extrude, combined, flip);
        }
        void EmitWall(IReadOnlyList<Vec2> loop) {
            for (var i = 0; i < loop.Count; i++) {
                Vec2 p0 = loop[i], p1 = loop[(i + 1) % loop.Count]; Vec3 a = new(p0.X, p0.Y, 0), b = new(p1.X, p1.Y, 0);
                IfcMath.EmitTri(sink, a, b, b + extrude, combined, flip); IfcMath.EmitTri(sink, a, b + extrude, a + extrude, combined, flip);
            }
        }
        EmitWall(outer); if (cleanHoles is not null) foreach (var h in cleanHoles) EmitWall(h);
    }

    private bool TryReadProfile(int id, int depth, out List<Vec2> outer, out List<List<Vec2>>? holes) {
        outer = []; holes = null;
        if (!this.Read(id, depth, out var buf, out var len)) return false;
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl) || !StepParse.SkipArgs(buf, ref p, len, 2)) return false;
        if (StepParse.Eq(buf, ns, nl, "IFCARBITRARYCLOSEDPROFILEDEF")) { outer = this.ReadCurve2D(StepParse.ReadRef(buf, ref p, len), depth + 1); return outer.Count >= 3; }
        if (StepParse.Eq(buf, ns, nl, "IFCARBITRARYPROFILEDEFWITHVOIDS")) {
            var cid = StepParse.ReadRef(buf, ref p, len); StepParse.Comma(buf, ref p, len);
            var inners = StepParse.ReadRefList(buf, ref p, len);
            outer = this.ReadCurve2D(cid, depth + 1);
            holes = inners.Select(i => this.ReadCurve2D(i, depth + 1)).Where(h => h.Count >= 3).ToList();
            return outer.Count >= 3;
        }
        var posId = StepParse.ReadRef(buf, ref p, len); StepParse.Comma(buf, ref p, len);
        var s = this.LengthToFeet; List<Vec2>? localOuter = null, localHole = null;
        if (StepParse.Eq(buf, ns, nl, "IFCRECTANGLEPROFILEDEF") || StepParse.Eq(buf, ns, nl, "IFCRECTANGLEHOLLOWPROFILEDEF")) {
            double hx = StepParse.ReadDouble(buf, ref p, len) * s * 0.5, hy = StepParse.NextDouble(buf, ref p, len) * s * 0.5;
            localOuter = [new(-hx, -hy), new(hx, -hy), new(hx, hy), new(-hx, hy)];
            if (StepParse.Eq(buf, ns, nl, "IFCRECTANGLEHOLLOWPROFILEDEF") && StepParse.NextDouble(buf, ref p, len) * s is > 0 and var t && hx - t > 1e-9 && hy - t > 1e-9)
                localHole = [new(-(hx - t), -(hy - t)), new(hx - t, -(hy - t)), new(hx - t, hy - t), new(-(hx - t), hy - t)];
        } else if (StepParse.Eq(buf, ns, nl, "IFCCIRCLEPROFILEDEF") || StepParse.Eq(buf, ns, nl, "IFCCIRCLEHOLLOWPROFILEDEF")) {
            var r = StepParse.ReadDouble(buf, ref p, len) * s; localOuter = SampleCircle(default, r, 0, 2 * Math.PI);
            if (StepParse.Eq(buf, ns, nl, "IFCCIRCLEHOLLOWPROFILEDEF") && StepParse.NextDouble(buf, ref p, len) * s is > 0 and var t && r - t > 1e-9)
                localHole = SampleCircle(default, r - t, 0, 2 * Math.PI);
        } else if (StepParse.Eq(buf, ns, nl, "IFCISHAPEPROFILEDEF")) {
            double w = StepParse.ReadDouble(buf, ref p, len) * s, d = StepParse.NextDouble(buf, ref p, len) * s, tw = StepParse.NextDouble(buf, ref p, len) * s, tf = StepParse.NextDouble(buf, ref p, len) * s;
            var fr = StepParse.Comma(buf, ref p, len) ? (StepParse.ReadNullableDouble(buf, ref p, len) ?? 0) * s : 0;
            localOuter = BuildIShape(w, d, tw, tf, fr);
        }
        if (localOuter is null) return false;
        var pos = this.ReadAxis2Placement2D(posId, depth + 1);
        outer = Transform2D(localOuter, pos);
        if (localHole is not null) holes = [Transform2D(localHole, pos)];
        return true;
    }

    private static List<Vec2> BuildIShape(double w, double d, double tw, double tf, double fr) {
        double hw = w * 0.5, hd = d * 0.5, htw = tw * 0.5, yIn = hd - tf, r = Math.Max(0, Math.Min(fr, Math.Min(hw - htw, yIn)));
        var pts = new List<Vec2>(28) { new(-hw, -hd), new(hw, -hd), new(hw, -yIn) };
        void Fillet(Vec2 c, double a0) {
            if (r <= 1e-9) { pts.Add(c); return; }
            for (var i = 0; i <= 4; i++) { var a = a0 - Math.PI * 0.5 * i / 4.0; pts.Add(new(c.X + r * Math.Cos(a), c.Y + r * Math.Sin(a))); }
        }
        Fillet(new(htw + r, -yIn + r), -Math.PI * 0.5); Fillet(new(htw + r, yIn - r), Math.PI);
        pts.Add(new(hw, yIn)); pts.Add(new(hw, hd)); pts.Add(new(-hw, hd)); pts.Add(new(-hw, yIn));
        Fillet(new(-htw - r, yIn - r), Math.PI * 0.5); Fillet(new(-htw - r, -yIn + r), 0);
        pts.Add(new(-hw, -yIn));
        return pts;
    }

    private static List<Vec2> Transform2D(List<Vec2> pts, (Vec2 Origin, Vec2 X, Vec2 Y) pos) =>
        pts.Select(pt => pos.Origin + pos.X * pt.X + pos.Y * pt.Y).ToList();

    private static List<Vec2> SampleCircle(Vec2 center, double r, double a0, double sweep, bool includeEnd = false) {
        var full = Math.Abs(sweep) >= 2 * Math.PI - 1e-6;
        var total = Math.Max(24, Math.Min(128, (int)Math.Ceiling(Math.PI * Math.Sqrt(Math.Max(r, 1e-4) / 0.001))));
        var segs = full ? total : Math.Max(4, (int)Math.Ceiling(Math.Abs(sweep) / (2 * Math.PI) * total));
        var count = includeEnd && !full ? segs + 1 : segs;
        var pts = new List<Vec2>(count);
        for (var i = 0; i < count; i++) { var a = a0 + sweep * i / segs; pts.Add(new(center.X + r * Math.Cos(a), center.Y + r * Math.Sin(a))); }
        return pts;
    }

    private List<Vec2> ReadCurve2D(int id, int depth) {
        if (id <= 0 || depth > 24 || !this.Read(id, depth, out var buf, out var len)) return [];
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return [];
        if (StepParse.Eq(buf, ns, nl, "IFCPOLYLINE")) return StepParse.ReadRefList(buf, ref p, len).Select(this.ReadPoint2).ToList();
        if (StepParse.Eq(buf, ns, nl, "IFCCIRCLE")) {
            var posId = StepParse.ReadRef(buf, ref p, len);
            return Transform2D(SampleCircle(default, StepParse.NextDouble(buf, ref p, len) * this.LengthToFeet, 0, 2 * Math.PI), this.ReadAxis2Placement2D(posId, depth + 1));
        }
        if (StepParse.Eq(buf, ns, nl, "IFCCOMPOSITECURVE")) {
            var pts = new List<Vec2>();
            foreach (var sid in StepParse.ReadRefList(buf, ref p, len)) {
                if (!this.ReadLeaf(sid, out var sbuf, out var sp, out var send)) continue;
                StepParse.TryReadEntityName(sbuf, ref sp, send, out _, out _); StepParse.SkipArgs(sbuf, ref sp, send, 1);
                var same = StepParse.ReadEnum(sbuf, ref sp, send) != "F";
                var segPts = this.ReadCurve2D(StepParse.NextRef(sbuf, ref sp, send), depth + 1);
                if (!same) segPts.Reverse();
                AppendPolyline(pts, segPts);
            }
            return pts;
        }
        if (StepParse.Eq(buf, ns, nl, "IFCTRIMMEDCURVE")) {
            var basisId = StepParse.ReadRef(buf, ref p, len); StepParse.Comma(buf, ref p, len);
            var t1 = ReadTrimSelect(buf, ref p, len); StepParse.Comma(buf, ref p, len);
            var t2 = ReadTrimSelect(buf, ref p, len);
            var sense = StepParse.NextEnum(buf, ref p, len) != "F";
            return this.SampleTrimmedCurve2D(basisId, t1, t2, sense, StepParse.NextEnum(buf, ref p, len), depth + 1);
        }
        if (StepParse.Eq(buf, ns, nl, "IFCINDEXEDPOLYCURVE")) {
            var ptListId = StepParse.ReadRef(buf, ref p, len); var segCopy = Array.Empty<byte>();
            if (StepParse.Comma(buf, ref p, len)) {
                StepParse.SkipWs(buf, ref p, len);
                if (p < len && buf[p] == (byte)'(') { var ss = p; StepParse.SkipValue(buf, ref p, len); segCopy = new byte[p - ss]; Buffer.BlockCopy(buf, ss, segCopy, 0, segCopy.Length); }
            }
            var pts = this.ReadPointList(ptListId, depth + 1).Select(v => new Vec2(v.X, v.Y)).ToArray();
            return pts.Length == 0 ? [] : segCopy.Length == 0 ? [.. pts] : SampleIndexedPolyCurve(pts, segCopy);
        }
        return [];
    }

    private static (int PointRef, double? Param) ReadTrimSelect(byte[] buf, ref int p, int len) {
        int ptRef = 0; double? param = null;
        if (!StepParse.Consume(buf, ref p, len, (byte)'(')) { StepParse.SkipValue(buf, ref p, len); return (0, null); }
        while (p < len) {
            StepParse.SkipWs(buf, ref p, len); if (p >= len || buf[p] == (byte)')') { if (p < len) p++; break; }
            if (buf[p] == (byte)'#') ptRef = StepParse.ReadRef(buf, ref p, len); else param = StepParse.ReadDouble(buf, ref p, len);
            StepParse.Comma(buf, ref p, len);
        }
        return (ptRef, param);
    }

    private List<Vec2> SampleTrimmedCurve2D(int basisId, (int PointRef, double? Param) t1, (int PointRef, double? Param) t2, bool sense, string? master, int depth) {
        if (!this.Read(basisId, depth, out var buf, out var len)) return [];
        var p = 0;
        if (!StepParse.TryReadEntityName(buf, ref p, len, out var ns, out var nl)) return [];
        if (StepParse.Eq(buf, ns, nl, "IFCCIRCLE")) {
            int posId = StepParse.ReadRef(buf, ref p, len); double r = StepParse.NextDouble(buf, ref p, len) * this.LengthToFeet;
            var pos = this.ReadAxis2Placement2D(posId, depth + 1);
            double Angle((int PointRef, double? Param) t) => !(master == "PARAMETER" && t.Param.HasValue) && t.PointRef > 0
                ? Math.Atan2((this.ReadPoint2(t.PointRef) - pos.Origin).Dot(pos.Y), (this.ReadPoint2(t.PointRef) - pos.Origin).Dot(pos.X))
                : (t.Param ?? 0) * this.AngleToRadians;
            double a1 = Angle(t1), sweep = Angle(t2) - a1;
            if (sense) { while (sweep <= 1e-9) sweep += 2 * Math.PI; if (sweep > 2 * Math.PI + 1e-9) sweep -= 2 * Math.PI; }
            else { while (sweep >= -1e-9) sweep -= 2 * Math.PI; if (sweep < -2 * Math.PI - 1e-9) sweep += 2 * Math.PI; }
            return Transform2D(SampleCircle(default, r, a1, sweep, includeEnd: true), pos);
        }
        if (StepParse.Eq(buf, ns, nl, "IFCLINE")) {
            int pntId = StepParse.ReadRef(buf, ref p, len), vecId = StepParse.NextRef(buf, ref p, len);
            Vec2 origin = this.ReadPoint2(pntId), dir = new(1, 0); var mag = this.LengthToFeet;
            if (vecId > 0 && this.ReadLeaf(vecId, out var vbuf, out var vp, out var vend)) {
                StepParse.TryReadEntityName(vbuf, ref vp, vend, out _, out _);
                var dRef = StepParse.ReadRef(vbuf, ref vp, vend);
                mag = StepParse.NextDouble(vbuf, ref vp, vend) * this.LengthToFeet;
                if (dRef > 0) dir = this.ReadDir2(dRef);
            }
            Vec2 Pt((int PointRef, double? Param) t) => t.PointRef > 0 ? this.ReadPoint2(t.PointRef) : origin + dir * (mag * (t.Param ?? 0));
            return [Pt(t1), Pt(t2)];
        }
        return [];
    }

    private static List<Vec2> SampleIndexedPolyCurve(Vec2[] pts, byte[] segBuf) {
        var result = new List<Vec2>(); int p = 0, len = segBuf.Length;
        if (!StepParse.Consume(segBuf, ref p, len, (byte)'(')) return result;
        while (p < len) {
            StepParse.SkipWs(segBuf, ref p, len); if (p >= len || segBuf[p] == (byte)')') break;
            var ns = p; while (p < len && StepParse.IsIdentChar(segBuf[p])) p++; var nl = p - ns;
            StepParse.Consume(segBuf, ref p, len, (byte)'(');
            var idx = StepParse.ReadIntList(segBuf, ref p, len);
            StepParse.Consume(segBuf, ref p, len, (byte)')'); StepParse.Comma(segBuf, ref p, len);
            if (StepParse.Eq(segBuf, ns, nl, "IFCLINEINDEX")) AppendPolyline(result, idx.Where(k => k >= 1 && k <= pts.Length).Select(k => pts[k - 1]).ToList());
            else if (StepParse.Eq(segBuf, ns, nl, "IFCARCINDEX") && idx.Length >= 3 && idx.Take(3).All(k => k >= 1 && k <= pts.Length))
                AppendPolyline(result, SampleThreePointArc(pts[idx[0] - 1], pts[idx[1] - 1], pts[idx[2] - 1]));
        }
        return result;
    }

    private static List<Vec2> SampleThreePointArc(Vec2 p1, Vec2 p2, Vec2 p3) {
        double ax = p1.X, ay = p1.Y, bx = p2.X, by = p2.Y, cx = p3.X, cy = p3.Y;
        var d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
        if (Math.Abs(d) < 1e-12) return [p1, p2, p3];
        var c = new Vec2(
            ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d,
            ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d);
        static double Norm(double v) => ((v % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        double r = Math.Sqrt((p1 - c).LengthSq), a1 = Math.Atan2(ay - c.Y, ax - c.X), ccw = Norm(Math.Atan2(cy - c.Y, cx - c.X) - a1);
        return SampleCircle(c, r, a1, Norm(Math.Atan2(by - c.Y, bx - c.X) - a1) < ccw ? ccw : ccw - 2 * Math.PI, includeEnd: true);
    }

    private static void AppendPolyline(List<Vec2> dest, List<Vec2> seg) {
        foreach (var pt in seg) if (dest.Count == 0 || (dest[^1] - pt).LengthSq >= 1e-14) dest.Add(pt);
    }
}