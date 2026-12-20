namespace Pe.Space.Ifc;

/// <summary>Named reason an IFC product produced no triangles.</summary>
public enum IfcOmissionReason {
    None = 0, OpeningElement, SpaceVolume, NoBodyRepresentation, CurveOnly, UnsupportedItem, EmptyGeometry
}

/// <summary>One indexed IFC product discovered from its reference to an <c>IfcProductDefinitionShape</c>.</summary>
public sealed record IfcProductInfo(int EntityId, string GlobalId, string ClassName, int PlacementId, int ShapeId, bool HasOpening);

/// <summary>Result of tessellating one IFC product into world-frame triangles in feet.</summary>
public sealed record IfcTessellation(
    Triangle3[] Triangles, Aabb Bounds, bool Approximate, bool HasOpening, bool HasGeneralBoolean,
    IfcOmissionReason Omission, string? UnsupportedClass = null
);

/// <summary>Portable direct IFC reader: single-pass STEP index, on-demand tessellation in feet.</summary>
public sealed class IfcDocument : IDisposable {
    private readonly StepFile _file;
    private readonly IfcGeometry _geometry;
    private readonly List<IfcProductInfo> _products;
    private readonly Dictionary<string, IfcProductInfo> _byGlobalId;
    private readonly Dictionary<int, Aabb?> _boxCache = [];
    private readonly object _sync = new();

    private IfcDocument(string path, StepFile file) {
        this.FilePath = path;
        this._file = file;
        this._geometry = new IfcGeometry(file);
        this._products = new(file.ProductCandidates.Count);
        this._byGlobalId = new(file.ProductCandidates.Count, StringComparer.Ordinal);
        var scratch = new byte[4096];

        foreach (var (entityId, shapeId) in file.ProductCandidates) {
            if (!file.ShapeIds.Contains(shapeId) || !file.TryReadLeaf(entityId, ref scratch, out var buf, out var p, out var end)) continue;
            if (!StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) continue;
            var className = StepParse.ReadUpper(buf, ns, nl);
            var globalId = StepParse.ReadString(buf, ref p, end) ?? "";
            var placementId = StepParse.Comma(buf, ref p, end) && StepParse.SkipArgs(buf, ref p, end, 4) ? StepParse.ReadRef(buf, ref p, end) : 0;
            var info = new IfcProductInfo(entityId, globalId, className, placementId, shapeId, file.VoidedProductIds.Contains(entityId));
            this._products.Add(info);
            if (!string.IsNullOrEmpty(globalId) && !this._byGlobalId.ContainsKey(globalId)) this._byGlobalId[globalId] = info;
        }
    }

    public string FilePath { get; }
    public int EntityCount => this._file.EntityCount;
    public double LengthToFeet => this._geometry.LengthToFeet;
    public double AngleToRadians => this._geometry.AngleToRadians;
    public IReadOnlyList<IfcProductInfo> Products => this._products;

    public static IfcDocument Open(string path) {
        if (string.IsNullOrWhiteSpace(path)) throw new ArgumentException("IFC path is required.", nameof(path));
        var file = StepFile.Open(path);
        try { return new IfcDocument(path, file); }
        catch { file.Dispose(); throw; }
    }

    public void Dispose() => this._file.Dispose();
    public bool TryGetProduct(string globalId, out IfcProductInfo product) => this._byGlobalId.TryGetValue(globalId, out product!);

    public IfcTessellation Tessellate(IfcProductInfo product) {
        if (product.ClassName == "IFCOPENINGELEMENT") return new([], Aabb.Empty, false, false, false, IfcOmissionReason.OpeningElement);
        if (product.ClassName == "IFCSPACE") return new([], Aabb.Empty, false, false, false, IfcOmissionReason.SpaceVolume);
        lock (this._sync) {
            var state = new IfcGeometry.EmitState();
            this._geometry.TessellateShape(product.ShapeId, this._geometry.ReadPlacement(product.PlacementId), state);
            if (state.Triangles.Count > 0) {
                var tris = state.Triangles.ToArray();
                var box = Aabb.Empty;
                for (var i = 0; i < tris.Length; i++) box = box.Include(tris[i].A).Include(tris[i].B).Include(tris[i].C);
                this._boxCache[product.EntityId] = box;
                return new(tris, box, product.HasOpening || state.HasGeneralBoolean, product.HasOpening, state.HasGeneralBoolean, IfcOmissionReason.None);
            }
            this._boxCache[product.EntityId] = null;
            var reason = state.SawUnsupported ? IfcOmissionReason.UnsupportedItem
                : state.SawCurveOnly ? IfcOmissionReason.CurveOnly
                : state.SawBody ? IfcOmissionReason.EmptyGeometry : IfcOmissionReason.NoBodyRepresentation;
            return new([], Aabb.Empty, product.HasOpening, product.HasOpening, state.HasGeneralBoolean, reason, state.UnsupportedClass);
        }
    }

    public Aabb? TryGetBounds(IfcProductInfo product) {
        if (product.ClassName is "IFCOPENINGELEMENT" or "IFCSPACE") return null;
        lock (this._sync) { if (this._boxCache.TryGetValue(product.EntityId, out var cached)) return cached; }
        var result = this.Tessellate(product);
        return result.Triangles.Length > 0 ? result.Bounds : null;
    }

    public IEnumerable<(IfcProductInfo Product, IfcTessellation Geometry)> QueryCrop(Aabb cropFt) {
        foreach (var product in this._products) {
            if (this.TryGetBounds(product) is not { } b || !b.Overlaps(cropFt)) continue;
            var geom = this.Tessellate(product);
            if (geom.Triangles.Length > 0) yield return (product, geom);
        }
    }

    public bool IsExactlyFaceted(IfcProductInfo product) {
        if (product.HasOpening || product.ClassName is "IFCOPENINGELEMENT" or "IFCSPACE") return false;
        lock (this._sync) {
            var buf = new byte[4096];
            if (!this._file.TryReadRecord(product.ShapeId, ref buf, out var len)) return false;
            var p = 0;
            if (!StepParse.TryReadEntityName(buf, ref p, len, out _, out _) || !StepParse.SkipArgs(buf, ref p, len, 2)) return false;
            var sawBody = false;
            foreach (var rid in StepParse.ReadRefList(buf, ref p, len)) {
                if (!this._file.TryReadLeaf(rid, ref buf, out var rbuf, out var rp, out var rend)) continue;
                if (!StepParse.TryReadEntityName(rbuf, ref rp, rend, out var ns, out var nl) || !StepParse.Eq(rbuf, ns, nl, "IFCSHAPEREPRESENTATION")) continue;
                StepParse.SkipArgs(rbuf, ref rp, rend, 1);
                var ident = StepParse.ReadString(rbuf, ref rp, rend) ?? ""; StepParse.Comma(rbuf, ref rp, rend);
                var repType = StepParse.ReadString(rbuf, ref rp, rend) ?? "";
                if (!ident.Equals("Body", StringComparison.OrdinalIgnoreCase) && ident.Length > 0) continue;
                if (repType is not ("Tessellation" or "Brep" or "SurfaceModel")) return false;
                sawBody = true;
            }
            return sawBody;
        }
    }
}