namespace Pe.Space.Ifc;

/// <summary>Named reason an IFC product falls back to native Revit geometry.</summary>
public enum IfcOmissionReason {
    None = 0, OpeningElement, SpaceVolume, HasOpening, HasBoolean, NoBodyRepresentation, CurveOnly, UnsupportedItem, EmptyGeometry
}

/// <summary>One indexed IFC product (with its own body shape) or bodyless aggregate parent (e.g. <c>IfcElementAssembly</c>).</summary>
public sealed record IfcProductInfo(
    int EntityId, string GlobalId, string ClassName, int PlacementId, int ShapeId, bool HasOpening, int[]? ChildEntityIds = null
) {
    public bool IsAssembly => this.ChildEntityIds is { Length: > 0 };
}

/// <summary>Result of tessellating one strictly faceted IFC product or assembly into link-local feet.</summary>
public sealed record IfcTessellation(
    Triangle3[] Triangles, Aabb Bounds, bool IsSolid, IfcOmissionReason Omission, string? UnsupportedClass = null
);

/// <summary>Portable direct IFC reader: single-pass STEP index, strictly faceted on-demand tessellation in feet.</summary>
public sealed class IfcDocument : IDisposable {
    private readonly StepFile _file;
    private readonly IfcGeometry _geometry;
    private readonly List<IfcProductInfo> _products, _assemblies = [];
    private readonly Dictionary<int, IfcProductInfo> _byEntityId;
    private readonly Dictionary<string, IfcProductInfo> _byGlobalId;
    private readonly object _sync = new();

    private IfcDocument(string path, StepFile file) {
        this.FilePath = path; this._file = file; this._geometry = new IfcGeometry(file);
        this._products = new(file.ProductCandidates.Count);
        this._byEntityId = new(file.ProductCandidates.Count);
        this._byGlobalId = new(file.ProductCandidates.Count + file.Aggregates.Count, StringComparer.Ordinal);
        var seenGuids = new HashSet<string>(StringComparer.Ordinal);
        var scratch = new byte[4096];
        void RegisterGuid(string globalId, IfcProductInfo? info) {
            if (string.IsNullOrEmpty(globalId)) return;
            if (!seenGuids.Add(globalId)) this._byGlobalId.Remove(globalId);
            else if (info is not null) this._byGlobalId[globalId] = info;
        }

        foreach (var (entityId, shapeId) in file.ProductCandidates) {
            if (!file.ShapeIds.Contains(shapeId) || !file.TryReadLeaf(entityId, ref scratch, out var buf, out var p, out var end)) continue;
            if (!StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) continue;
            var className = StepParse.ReadUpper(buf, ns, nl);
            var globalId = StepParse.ReadString(buf, ref p, end) ?? "";
            var placementId = StepParse.Comma(buf, ref p, end) && StepParse.SkipArgs(buf, ref p, end, 4) ? StepParse.ReadRef(buf, ref p, end) : 0;
            var info = new IfcProductInfo(entityId, globalId, className, placementId, shapeId, file.VoidedProductIds.Contains(entityId));
            this._products.Add(info);
            this._byEntityId[entityId] = info;
            RegisterGuid(globalId, info);
        }

        // Index bodyless aggregate parents (IfcElementAssembly, IfcRoof, IfcStair, ...) from their direct geometric children.
        // Direct children only: sub-assemblies carry their own Revit elements (verified on Chadds BOTH-type assemblies).
        foreach (var kv in file.Aggregates) {
            int parentId = kv.Key;
            if (this._byEntityId.ContainsKey(parentId) || !file.TryReadLeaf(parentId, ref scratch, out var buf, out var p, out var end)) continue;
            if (!StepParse.TryReadEntityName(buf, ref p, end, out var ns, out var nl)) continue;
            var className = StepParse.ReadUpper(buf, ns, nl);
            if (className is "IFCPROJECT" or "IFCSITE" or "IFCBUILDING" or "IFCBUILDINGSTOREY" or "IFCSPACE" or "IFCOPENINGELEMENT" or "IFCANNOTATION" or "IFCGRID" or "IFCSPATIALZONE") continue;

            var globalId = StepParse.ReadString(buf, ref p, end) ?? "";
            var children = new List<int>(kv.Value.Count);
            var hasOpening = file.VoidedProductIds.Contains(parentId);
            foreach (var cid in kv.Value) {
                if (!this._byEntityId.TryGetValue(cid, out var child) || child.ClassName is "IFCOPENINGELEMENT" or "IFCSPACE" or "IFCANNOTATION" or "IFCGRID") continue;
                children.Add(cid);
                if (child.HasOpening) hasOpening = true;
            }
            if (children.Count == 0) { RegisterGuid(globalId, null); continue; }

            var placementId = StepParse.Comma(buf, ref p, end) && StepParse.SkipArgs(buf, ref p, end, 4) ? StepParse.ReadRef(buf, ref p, end) : 0;
            var info = new IfcProductInfo(parentId, globalId, className, placementId, 0, hasOpening, children.ToArray());
            this._assemblies.Add(info);
            RegisterGuid(globalId, info);
        }
    }

    public string FilePath { get; }
    public int EntityCount => this._file.EntityCount;
    public double LengthToFeet => this._geometry.LengthToFeet;
    public IReadOnlyList<IfcProductInfo> Products => this._products;
    public IReadOnlyList<IfcProductInfo> Assemblies => this._assemblies;

    public static IfcDocument Open(string path) {
        if (string.IsNullOrWhiteSpace(path)) throw new ArgumentException("IFC path is required.", nameof(path));
        var file = StepFile.Open(path);
        try { return new IfcDocument(path, file); }
        catch { file.Dispose(); throw; }
    }

    public void Dispose() => this._file.Dispose();
    public bool TryGetProduct(string globalId, out IfcProductInfo product) => this._byGlobalId.TryGetValue(globalId, out product!);

    public bool IsExactlyFaceted(IfcProductInfo product) {
        if (product.HasOpening || product.ClassName is "IFCOPENINGELEMENT" or "IFCSPACE") return false;
        lock (this._sync) {
            if (!this._geometry.TryReadPlacement(product.PlacementId, out _)) return false;
            if (!product.IsAssembly) return this._geometry.IsShapeFaceted(product.ShapeId);
            return product.ChildEntityIds!.All(cid => {
                var c = this._byEntityId[cid];
                return !c.HasOpening && this._geometry.TryReadPlacement(c.PlacementId, out _) && this._geometry.IsShapeFaceted(c.ShapeId);
            });
        }
    }

    public IfcTessellation Tessellate(IfcProductInfo product) {
        if (product.ClassName == "IFCOPENINGELEMENT") return new([], Aabb.Empty, false, IfcOmissionReason.OpeningElement);
        if (product.ClassName == "IFCSPACE") return new([], Aabb.Empty, false, IfcOmissionReason.SpaceVolume);
        if (product.HasOpening) return new([], Aabb.Empty, false, IfcOmissionReason.HasOpening);
        lock (this._sync) {
            if (!this._geometry.TryReadPlacement(product.PlacementId, out var frame))
                return new([], Aabb.Empty, false, IfcOmissionReason.UnsupportedItem, "PLACEMENT");
            var state = new IfcGeometry.EmitState();
            if (!product.IsAssembly) {
                this._geometry.TessellateShape(product.ShapeId, frame, state);
            } else {
                foreach (var cid in product.ChildEntityIds!) {
                    var child = this._byEntityId[cid];
                    if (child.HasOpening) return new([], Aabb.Empty, false, IfcOmissionReason.HasOpening);
                    if (!this._geometry.TryReadPlacement(child.PlacementId, out var childFrame))
                        return new([], Aabb.Empty, false, IfcOmissionReason.UnsupportedItem, "PLACEMENT");
                    this._geometry.TessellateShape(child.ShapeId, child.PlacementId > 0 ? childFrame : frame, state);
                    if (state.SawUnsupported) break;
                }
            }
            if (state.SawUnsupported)
                return new([], Aabb.Empty, false, state.SawBoolean ? IfcOmissionReason.HasBoolean : state.SawCurveOnly && state.Triangles.Count == 0 ? IfcOmissionReason.CurveOnly : IfcOmissionReason.UnsupportedItem, state.UnsupportedClass);
            if (state.Triangles.Count > 0) {
                var tris = state.Triangles.ToArray();
                var box = Aabb.Empty;
                for (var i = 0; i < tris.Length; i++) box = box.Include(tris[i].A).Include(tris[i].B).Include(tris[i].C);
                return new(tris, box, state.SawSolid, IfcOmissionReason.None);
            }
            return new([], Aabb.Empty, false, state.SawCurveOnly ? IfcOmissionReason.CurveOnly : state.SawBody ? IfcOmissionReason.EmptyGeometry : IfcOmissionReason.NoBodyRepresentation);
        }
    }
}
