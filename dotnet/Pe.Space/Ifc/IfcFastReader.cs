using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;

namespace Pe.Space.Ifc;

/// <summary>Why a physical IFC product with a shape representation did not become clean geometry.</summary>
public enum IfcSkipReason {
    UnsupportedGeometry,
    UnresolvedPlacement,
    Malformed,
    EmptyBody,
    DuplicateGlobalId
}

/// <summary>One physical IFC product that could not be safely triangulated into source-local triangles.</summary>
public sealed record IfcSkippedElement(
    int StepId,
    string? GlobalId,
    string IfcClass,
    string Category,
    IfcSkipReason Reason
);

/// <summary>One IFC product with a tessellated body in IFC source-local feet (NOT host coordinates).
/// <see cref="LocalVertices" /> holds three packed float32 vertices per triangle.</summary>
public sealed record IfcElement(
    int StepId,
    string GlobalId,
    string IfcClass,
    string Category,
    HeightRole HeightRole,
    Vector3[] LocalVertices,
    Aabb LocalBox,
    bool HasApproximatedFaces = false,
    bool HasUnsupportedItems = false
) {
    public int TriangleCount => this.LocalVertices.Length / 3;
}

/// <summary>Immutable identity and unit metadata of one parsed IFC source file, distinct from any Revit identity.</summary>
public sealed record IfcSourceIdentity(
    string FileSha256,
    long FileByteLength,
    string Schema,
    string LengthUnit,
    double FeetPerUnit,
    bool LengthUnitResolved
);

/// <summary>What one IFC file yielded in source-local feet, and an honest account of what it did not (ADR 0042).</summary>
public sealed class IfcReadResult {
    public required IfcSourceIdentity Identity { get; init; }
    public required IfcElement[] Elements { get; init; }
    public required IfcSkippedElement[] SkippedElements { get; init; }
    public required long TriangleCount { get; init; }
    public required Aabb LocalBounds { get; init; }
    public required long RecordCount { get; init; }
    public required long MalformedRecords { get; init; }
    /// <summary>Geometry this reader cannot tessellate, by IFC entity name. Counted over the whole file, reached or not.</summary>
    public required SortedDictionary<string, long> UnsupportedGeometryCounts { get; init; }
    /// <summary>Shape definitions no recognised product class owns: an IFC class missing from the class table.</summary>
    public required long UnclaimedShapeCount { get; init; }
    public required long ProductsWithoutRepresentation { get; init; }
    public required long NonPhysicalProductsSkipped { get; init; }
    public required long ProductsWithoutTriangles { get; init; }
    public required long ProductsWithUnresolvedPlacement { get; init; }
    public required long MalformedProducts { get; init; }
    public required long NonBodyRepresentationsSkipped { get; init; }
    public required long DuplicateGlobalIdCount { get; init; }
    public required long DegenerateTrianglesSkipped { get; init; }
    /// <summary>Convex faces with more than three vertices, fan triangulated (geometrically exact).</summary>
    public required long ConvexNgonsTriangulated { get; init; }
    /// <summary>Concave simple planar faces ear-clipped in 2D projection.</summary>
    public required long ConcaveNgonsEarClipped { get; init; }
    /// <summary>Non-simple or degenerate faces where ear-clipping failed and fell back to fan triangulation (approximate).</summary>
    public required long FallbackFanNgons { get; init; }
    /// <summary>Faces with inner void loops cleanly cut and ear-clipped in 2D projection.</summary>
    public required long FacesWithVoidsTriangulated { get; init; }
    /// <summary>Faces with inner void loops that fell back to their outer loop alone (approximate).</summary>
    public required long FacesWithVoidsOuterOnly { get; init; }
    /// <summary>Physical products affected by <c>IFCRELVOIDSELEMENT</c> (directly or via <c>IFCRELAGGREGATES</c> parent), needing boolean subtraction.</summary>
    public required long ProductsAffectedByVoids { get; init; }
    public required double IndexSeconds { get; init; }
    public required double ResolveSeconds { get; init; }

    public long UnsupportedGeometryTotal => this.UnsupportedGeometryCounts.Values.Sum();

    /// <summary>True only when every physical shape in the file became triangles with resolved units and no errors.
    /// False means a caller still needs native Revit for the rest and must never certify CLEAR through this source.</summary>
    public bool CoverageComplete =>
        this.UnsupportedGeometryCounts.Count == 0
        && this.UnclaimedShapeCount == 0
        && this.Identity.LengthUnitResolved
        && this.ProductsWithoutTriangles == 0
        && this.ProductsWithUnresolvedPlacement == 0
        && this.MalformedProducts == 0
        && this.MalformedRecords == 0
        && this.DuplicateGlobalIdCount == 0
        && this.SkippedElements.Length == 0
        && !this.Elements.Any(e => e.HasUnsupportedItems);

    /// <summary>True when no face was approximated: no fallback fan on a non-simple polygon and no dropped inner void.</summary>
    public bool GeometryExact => this.FallbackFanNgons == 0 && this.FacesWithVoidsOuterOnly == 0;
}

/// <summary>Multi-core portable reader for tessellated IFC4 / IFC2x3 STEP files. Operates on raw UTF-8 bytes
/// in IFC source-local feet without allocating per record, reading polygonal face sets, triangulated face sets,
/// and faceted b-reps, while tracking every unsupported shape, omission, and approximation honestly.</summary>
public static unsafe class IfcFastReader {
    public const int DefaultChunkBytes = 4 << 20;

    /// <summary>Reads IFC bytes already in memory (source-local feet). Computes <c>FileSha256</c> when omitted.</summary>
    public static IfcReadResult Parse(
        ReadOnlySpan<byte> bytes,
        string? fileSha256 = null,
        int threads = 0,
        int chunkBytes = DefaultChunkBytes
    ) {
        fixed (byte* p = bytes) {
            return Parse(p, bytes.Length, fileSha256, threads, chunkBytes);
        }
    }

    /// <summary>Reads IFC bytes from an unmanaged/memory-mapped pointer (source-local feet) with zero managed copy
    /// of the file bytes. Caller owns pinning/mapping lifetime across the call.</summary>
    public static IfcReadResult Parse(
        byte* bytes,
        long length,
        string? fileSha256 = null,
        int threads = 0,
        int chunkBytes = DefaultChunkBytes
    ) {
        if (length < 0) throw new ArgumentOutOfRangeException(nameof(length), "IFC byte length cannot be negative.");
        if (bytes == null && length > 0) throw new ArgumentNullException(nameof(bytes));
        var sha = string.IsNullOrWhiteSpace(fileSha256)
            ? ComputeSha256Hex(bytes, length)
            : NormalizeSha256(fileSha256!);
        return new IfcSession(bytes, length, sha).Run(threads, chunkBytes);
    }

    /// <summary>Streams a SHA-256 digest in 1 MiB blocks from an unmanaged/memory-mapped buffer without allocating the whole file.</summary>
    public static string ComputeSha256Hex(byte* bytes, long length) {
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buf = new byte[Math.Min(1 << 20, Math.Max(1, length))];
        long offset = 0;
        while (offset < length) {
            var count = (int)Math.Min(buf.Length, length - offset);
            fixed (byte* dst = buf) {
                Buffer.MemoryCopy(bytes + offset, dst, buf.Length, count);
            }
            sha.AppendData(buf, 0, count);
            offset += count;
        }
        return FormatHex(sha.GetHashAndReset());
    }

    /// <summary>Streams a SHA-256 digest from any readable stream without holding the file in RAM.</summary>
    public static string ComputeSha256Hex(Stream stream) {
        if (stream is null) throw new ArgumentNullException(nameof(stream));
        using var sha = SHA256.Create();
        return FormatHex(sha.ComputeHash(stream));
    }

    private static string NormalizeSha256(string sha) {
        var trimmed = sha.Trim().ToLowerInvariant();
        if (trimmed.Length != 64)
            throw new ArgumentException($"Expected a 64-character hex SHA-256 digest, got length {trimmed.Length}.", nameof(sha));
        foreach (var ch in trimmed) {
            if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')))
                throw new ArgumentException("SHA-256 digest must contain only hexadecimal characters.", nameof(sha));
        }
        return trimmed;
    }

    private static string FormatHex(byte[] hash) {
        const string Hex = "0123456789abcdef";
        var chars = new char[hash.Length * 2];
        for (var i = 0; i < hash.Length; i++) {
            chars[2 * i] = Hex[hash[i] >> 4];
            chars[(2 * i) + 1] = Hex[hash[i] & 0xF];
        }
        return new string(chars);
    }
}

internal sealed unsafe class IfcSession {
    private const long OffsetMask = (1L << 56) - 1;
    // ponytail: the id table is dense (8 bytes per id up to the largest), right for exporters numbering 1..N.
    // A file with sparse ids past this cap is refused; switch to sorted (id, offset) pairs if one appears.
    private const int MaxDenseId = 400_000_000;
    private const double MetersPerFoot = 0.3048;

    private enum Kind : byte {
        None, Product, ProductDefinitionShape, ShapeRepresentation, PolygonalFaceSet, TriangulatedFaceSet, FacetedBrep,
        ShellBasedSurfaceModel, FaceBasedSurfaceModel, MappedItem, RepresentationMap, CartesianTransform3D, CartesianTransform3DNonUniform,
        PointList3D, IndexedFace, IndexedFaceWithVoids, ClosedShell, OpenShell, ConnectedFaceSet, Face, FaceOuterBound, FaceBound, PolyLoop,
        CartesianPoint, Direction, Axis2Placement3D, LocalPlacement, SiUnit, ConversionBasedUnit, MeasureWithUnit,
        UnitAssignment, RelVoidsElement, RelAggregates, Unsupported
    }

    // Class-level IFC-to-Revit category + HeightRole table. Unverified against every Revit IFC mapping table:
    // predefined types (e.g. ROOF slab vs FLOOR slab) are not followed here. Null category = non-physical product.
    private static readonly (string Class, string? Category, HeightRole Role)[] ProductClasses = [
        ("IFCBEAM", "Structural Framing", HeightRole.ByGeometry), ("IFCBEAMSTANDARDCASE", "Structural Framing", HeightRole.ByGeometry),
        ("IFCMEMBER", "Structural Framing", HeightRole.ByGeometry), ("IFCMEMBERSTANDARDCASE", "Structural Framing", HeightRole.ByGeometry),
        ("IFCCOLUMN", "Columns", HeightRole.ByGeometry), ("IFCCOLUMNSTANDARDCASE", "Columns", HeightRole.ByGeometry),
        ("IFCFOOTING", "Structural Foundations", HeightRole.ByGeometry), ("IFCPILE", "Structural Foundations", HeightRole.ByGeometry),
        ("IFCREINFORCINGBAR", "Structural Rebar", HeightRole.ByGeometry), ("IFCREINFORCINGMESH", "Structural Rebar", HeightRole.ByGeometry),
        ("IFCTENDON", "Structural Rebar", HeightRole.ByGeometry),
        ("IFCPLATE", "Generic Models", HeightRole.ByGeometry), ("IFCPLATESTANDARDCASE", "Generic Models", HeightRole.ByGeometry),
        ("IFCFASTENER", "Generic Models", HeightRole.ByGeometry), ("IFCMECHANICALFASTENER", "Generic Models", HeightRole.ByGeometry),
        ("IFCDISCRETEACCESSORY", "Generic Models", HeightRole.ByGeometry),
        ("IFCBUILDINGELEMENTPROXY", "Generic Models", HeightRole.ByGeometry), ("IFCBUILDINGELEMENTPART", "Parts", HeightRole.ByGeometry),
        ("IFCPROXY", "Generic Models", HeightRole.ByGeometry), ("IFCBUILDINGELEMENT", "Generic Models", HeightRole.ByGeometry),
        ("IFCCIVILELEMENT", "Generic Models", HeightRole.ByGeometry), ("IFCPROJECTIONELEMENT", "Generic Models", HeightRole.ByGeometry),
        ("IFCEQUIPMENTELEMENT", "Mechanical Equipment", HeightRole.None), ("IFCELECTRICALELEMENT", "Electrical Equipment", HeightRole.None),
        ("IFCELEMENTASSEMBLY", "Generic Models", HeightRole.ByGeometry),
        ("IFCWALL", "Walls", HeightRole.ByGeometry), ("IFCWALLSTANDARDCASE", "Walls", HeightRole.ByGeometry),
        ("IFCWALLELEMENTEDCASE", "Walls", HeightRole.ByGeometry), ("IFCCURTAINWALL", "Walls", HeightRole.ByGeometry),
        ("IFCSLAB", "Floors", HeightRole.Floor | HeightRole.Overhead), ("IFCSLABSTANDARDCASE", "Floors", HeightRole.Floor | HeightRole.Overhead),
        ("IFCSLABELEMENTEDCASE", "Floors", HeightRole.Floor | HeightRole.Overhead),
        ("IFCROOF", "Roofs", HeightRole.Overhead), ("IFCCOVERING", "Ceilings", HeightRole.Overhead),
        ("IFCDOOR", "Doors", HeightRole.ByGeometry), ("IFCDOORSTANDARDCASE", "Doors", HeightRole.ByGeometry),
        ("IFCWINDOW", "Windows", HeightRole.ByGeometry), ("IFCWINDOWSTANDARDCASE", "Windows", HeightRole.ByGeometry),
        ("IFCSTAIR", "Stairs", HeightRole.ByGeometry), ("IFCSTAIRFLIGHT", "Stairs", HeightRole.ByGeometry),
        ("IFCRAMP", "Ramps", HeightRole.ByGeometry), ("IFCRAMPFLIGHT", "Ramps", HeightRole.ByGeometry),
        ("IFCRAILING", "Railings", HeightRole.ByGeometry),
        ("IFCFURNISHINGELEMENT", "Furniture", HeightRole.None), ("IFCFURNITURE", "Furniture", HeightRole.None),
        ("IFCSYSTEMFURNITUREELEMENT", "Furniture", HeightRole.None),
        ("IFCSITE", "Site", HeightRole.ByGeometry), ("IFCGEOGRAPHICELEMENT", "Site", HeightRole.ByGeometry),
        ("IFCCHIMNEY", "Generic Models", HeightRole.ByGeometry), ("IFCSHADINGDEVICE", "Generic Models", HeightRole.ByGeometry),
        ("IFCTRANSPORTELEMENT", "Specialty Equipment", HeightRole.ByGeometry),
        ("IFCDUCTSEGMENT", "Ducts", HeightRole.None), ("IFCDUCTFITTING", "Duct Fittings", HeightRole.None),
        ("IFCDAMPER", "Duct Accessories", HeightRole.None), ("IFCAIRTERMINAL", "Air Terminals", HeightRole.None),
        ("IFCPIPESEGMENT", "Pipes", HeightRole.None), ("IFCPIPEFITTING", "Pipe Fittings", HeightRole.None),
        ("IFCVALVE", "Pipe Accessories", HeightRole.None),
        ("IFCCABLECARRIERSEGMENT", "Cable Trays", HeightRole.None), ("IFCCABLECARRIERFITTING", "Cable Tray Fittings", HeightRole.None),
        ("IFCFAN", "Mechanical Equipment", HeightRole.None), ("IFCPUMP", "Mechanical Equipment", HeightRole.None),
        ("IFCBOILER", "Mechanical Equipment", HeightRole.None), ("IFCCHILLER", "Mechanical Equipment", HeightRole.None),
        ("IFCCOIL", "Mechanical Equipment", HeightRole.None), ("IFCTANK", "Mechanical Equipment", HeightRole.None),
        ("IFCUNITARYEQUIPMENT", "Mechanical Equipment", HeightRole.None), ("IFCAIRTERMINALBOX", "Mechanical Equipment", HeightRole.None),
        ("IFCAIRTOAIRHEATRECOVERY", "Mechanical Equipment", HeightRole.None), ("IFCHEATEXCHANGER", "Mechanical Equipment", HeightRole.None),
        ("IFCCOMPRESSOR", "Mechanical Equipment", HeightRole.None), ("IFCCOOLINGTOWER", "Mechanical Equipment", HeightRole.None),
        ("IFCSPACEHEATER", "Mechanical Equipment", HeightRole.None), ("IFCFILTER", "Mechanical Equipment", HeightRole.None),
        ("IFCENERGYCONVERSIONDEVICE", "Mechanical Equipment", HeightRole.None), ("IFCFLOWMOVINGDEVICE", "Mechanical Equipment", HeightRole.None),
        ("IFCFLOWSTORAGEDEVICE", "Mechanical Equipment", HeightRole.None), ("IFCFLOWTREATMENTDEVICE", "Mechanical Equipment", HeightRole.None),
        ("IFCFLOWSEGMENT", "Generic Models", HeightRole.None), ("IFCFLOWFITTING", "Generic Models", HeightRole.None),
        ("IFCFLOWTERMINAL", "Generic Models", HeightRole.None), ("IFCFLOWCONTROLLER", "Generic Models", HeightRole.None),
        ("IFCDISTRIBUTIONELEMENT", "Generic Models", HeightRole.None), ("IFCDISTRIBUTIONFLOWELEMENT", "Generic Models", HeightRole.None),
        ("IFCDISTRIBUTIONCONTROLELEMENT", "Generic Models", HeightRole.None), ("IFCDISTRIBUTIONCHAMBERELEMENT", "Generic Models", HeightRole.None),
        ("IFCCABLESEGMENT", "Generic Models", HeightRole.None),
        ("IFCSANITARYTERMINAL", "Plumbing Fixtures", HeightRole.None), ("IFCFIRESUPPRESSIONTERMINAL", "Sprinklers", HeightRole.None),
        ("IFCLIGHTFIXTURE", "Lighting Fixtures", HeightRole.None),
        ("IFCELECTRICAPPLIANCE", "Electrical Equipment", HeightRole.None), ("IFCELECTRICDISTRIBUTIONBOARD", "Electrical Equipment", HeightRole.None),
        ("IFCTRANSFORMER", "Electrical Equipment", HeightRole.None), ("IFCELECTRICGENERATOR", "Electrical Equipment", HeightRole.None),
        ("IFCELECTRICMOTOR", "Electrical Equipment", HeightRole.None),
        ("IFCOUTLET", "Electrical Fixtures", HeightRole.None), ("IFCSWITCHINGDEVICE", "Electrical Fixtures", HeightRole.None),
        ("IFCJUNCTIONBOX", "Electrical Fixtures", HeightRole.None),
        ("IFCOPENINGELEMENT", null, HeightRole.None), ("IFCOPENINGSTANDARDCASE", null, HeightRole.None),
        ("IFCSPACE", null, HeightRole.None), ("IFCANNOTATION", null, HeightRole.None),
        ("IFCGRID", null, HeightRole.None), ("IFCVIRTUALELEMENT", null, HeightRole.None),
    ];

    private static readonly string[] UnsupportedNames = [
        "IFCEXTRUDEDAREASOLID", "IFCEXTRUDEDAREASOLIDTAPERED", "IFCREVOLVEDAREASOLID", "IFCREVOLVEDAREASOLIDTAPERED",
        "IFCSURFACECURVESWEPTAREASOLID", "IFCFIXEDREFERENCESWEPTAREASOLID", "IFCSWEPTAREASOLID", "IFCSWEPTDISKSOLID",
        "IFCSWEPTDISKSOLIDPOLYGONAL", "IFCSECTIONEDSPINE", "IFCSECTIONEDSOLIDHORIZONTAL", "IFCBOOLEANRESULT",
        "IFCBOOLEANCLIPPINGRESULT", "IFCHALFSPACESOLID", "IFCPOLYGONALBOUNDEDHALFSPACE", "IFCBOXEDHALFSPACE", "IFCCSGSOLID",
        "IFCBLOCK", "IFCSPHERE", "IFCRIGHTCIRCULARCYLINDER", "IFCRIGHTCIRCULARCONE", "IFCRECTANGULARPYRAMID",
        "IFCADVANCEDBREP", "IFCADVANCEDBREPWITHVOIDS", "IFCFACETEDBREPWITHVOIDS",
        "IFCTRIANGULATEDIRREGULARNETWORK", "IFCBSPLINESURFACEWITHKNOTS",
        "IFCRATIONALBSPLINESURFACEWITHKNOTS", "IFCRELVOIDSELEMENT", "IFCRELPROJECTSELEMENT",
    ];
    private const string UnrecognisedItem = "(unrecognised representation item)";
    private const string NonPolyLoopBound = "(face bound that is not a poly loop)";

    private static readonly Dictionary<ulong, int> KindByHash = BuildKinds();

    private static Dictionary<ulong, int> BuildKinds() {
        var kinds = new Dictionary<ulong, int>();
        void Add(string name, Kind kind, int sub = 0) {
            var hash = 14695981039346656037UL;
            foreach (var c in name) hash = (hash ^ c) * 1099511628211UL;
            kinds.Add(hash, (int)kind | (sub << 8));
        }
        Add("IFCPRODUCTDEFINITIONSHAPE", Kind.ProductDefinitionShape);
        Add("IFCSHAPEREPRESENTATION", Kind.ShapeRepresentation);
        Add("IFCPOLYGONALFACESET", Kind.PolygonalFaceSet);
        Add("IFCTRIANGULATEDFACESET", Kind.TriangulatedFaceSet);
        Add("IFCFACETEDBREP", Kind.FacetedBrep);
        Add("IFCSHELLBASEDSURFACEMODEL", Kind.ShellBasedSurfaceModel);
        Add("IFCFACEBASEDSURFACEMODEL", Kind.FaceBasedSurfaceModel);
        Add("IFCMAPPEDITEM", Kind.MappedItem);
        Add("IFCREPRESENTATIONMAP", Kind.RepresentationMap);
        Add("IFCCARTESIANTRANSFORMATIONOPERATOR3D", Kind.CartesianTransform3D);
        Add("IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM", Kind.CartesianTransform3DNonUniform);
        Add("IFCCARTESIANPOINTLIST3D", Kind.PointList3D);
        Add("IFCINDEXEDPOLYGONALFACE", Kind.IndexedFace);
        Add("IFCINDEXEDPOLYGONALFACEWITHVOIDS", Kind.IndexedFaceWithVoids);
        Add("IFCCLOSEDSHELL", Kind.ClosedShell);
        Add("IFCOPENSHELL", Kind.OpenShell);
        Add("IFCCONNECTEDFACESET", Kind.ConnectedFaceSet);
        Add("IFCFACE", Kind.Face);
        Add("IFCFACEOUTERBOUND", Kind.FaceOuterBound);
        Add("IFCFACEBOUND", Kind.FaceBound);
        Add("IFCPOLYLOOP", Kind.PolyLoop);
        Add("IFCCARTESIANPOINT", Kind.CartesianPoint);
        Add("IFCDIRECTION", Kind.Direction);
        Add("IFCAXIS2PLACEMENT3D", Kind.Axis2Placement3D);
        Add("IFCLOCALPLACEMENT", Kind.LocalPlacement);
        Add("IFCSIUNIT", Kind.SiUnit);
        Add("IFCCONVERSIONBASEDUNIT", Kind.ConversionBasedUnit);
        Add("IFCMEASUREWITHUNIT", Kind.MeasureWithUnit);
        Add("IFCUNITASSIGNMENT", Kind.UnitAssignment);
        Add("IFCRELAGGREGATES", Kind.RelAggregates);
        for (var i = 0; i < ProductClasses.Length; i++) Add(ProductClasses[i].Class, Kind.Product, i);
        for (var i = 0; i < UnsupportedNames.Length; i++) {
            if (UnsupportedNames[i] == "IFCRELVOIDSELEMENT")
                Add(UnsupportedNames[i], Kind.RelVoidsElement, i);
            else
                Add(UnsupportedNames[i], Kind.Unsupported, i);
        }
        return kinds;
    }

    /// <summary>General 3D affine placement (supports rigid LocalPlacement plus scaled/mirrored MappedItem transforms).</summary>
    private readonly record struct Affine3(Vec3 Origin, Vec3 X, Vec3 Y, Vec3 Z, bool Reflected) {
        public static readonly Affine3 Identity = new(default, Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ, false);
        public bool IsIdentity => !this.Reflected && this.Origin == default && this.X == Vec3.UnitX && this.Y == Vec3.UnitY && this.Z == Vec3.UnitZ;
        public static Affine3 FromFrame(Frame3 f) => new(f.Origin, f.X, f.Y, f.Z, f.Reflected);
        public Vec3 Point(Vec3 p) => this.Origin + (this.X * p.X) + (this.Y * p.Y) + (this.Z * p.Z);
        public Vec3 Vector(Vec3 v) => (this.X * v.X) + (this.Y * v.Y) + (this.Z * v.Z);
        public Affine3 Compose(Affine3 child) {
            var nx = this.Vector(child.X);
            var ny = this.Vector(child.Y);
            var nz = this.Vector(child.Z);
            return new Affine3(this.Point(child.Origin), nx, ny, nz, nx.Cross(ny).Dot(nz) < 0);
        }
    }

    private readonly record struct ProductRec(int Id, long Args, int Class);

    private sealed class Counters {
        public long NoRepresentation, NonPhysical, NoTriangles, UnresolvedPlacement, Malformed, NonBodyReps,
            ConvexNgons, ConcaveNgons, FallbackFanNgons, FacesWithVoidsTriangulated, FacesWithVoidsOuterOnly,
            ClaimedShapes, UnrecognisedItems, NonPolyLoopBounds, DegenerateTriangles, VoidedProducts;

        public void Add(Counters o) {
            this.NoRepresentation += o.NoRepresentation; this.NonPhysical += o.NonPhysical; this.NoTriangles += o.NoTriangles;
            this.UnresolvedPlacement += o.UnresolvedPlacement; this.Malformed += o.Malformed; this.NonBodyReps += o.NonBodyReps;
            this.ConvexNgons += o.ConvexNgons; this.ConcaveNgons += o.ConcaveNgons; this.FallbackFanNgons += o.FallbackFanNgons;
            this.FacesWithVoidsTriangulated += o.FacesWithVoidsTriangulated; this.FacesWithVoidsOuterOnly += o.FacesWithVoidsOuterOnly;
            this.ClaimedShapes += o.ClaimedShapes; this.UnrecognisedItems += o.UnrecognisedItems;
            this.NonPolyLoopBounds += o.NonPolyLoopBounds; this.DegenerateTriangles += o.DegenerateTriangles;
            this.VoidedProducts += o.VoidedProducts;
        }
    }

    private sealed class Scratch {
        public readonly Counters C = new();
        public Vector3[] Points = new Vector3[4096];
        public int PointCount;
        public Vector3[] Out = new Vector3[16384];
        public int OutCount;
        public int[] Pn = new int[1024];
        public int PnCount;
        public Vector3[] Poly = new Vector3[64];
        public float[] PolyX = new float[64];
        public float[] PolyY = new float[64];
        public int[] PolyIdx = new int[64];
        public bool Bad;
        public bool HitUnsupported;
        public bool Approximated;

        public void AddPoint(Vector3 v) {
            if (this.PointCount == this.Points.Length) Array.Resize(ref this.Points, this.Points.Length * 2);
            this.Points[this.PointCount++] = v;
        }

        public void EnsurePolyCapacity(int count) {
            if (count <= this.Poly.Length) return;
            var next = Math.Max(count, this.Poly.Length * 2);
            Array.Resize(ref this.Poly, next);
            Array.Resize(ref this.PolyX, next);
            Array.Resize(ref this.PolyY, next);
            Array.Resize(ref this.PolyIdx, next);
        }

        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        public void Emit(Vector3 a, Vector3 b, Vector3 c) {
            // Drop zero-area triangles after float quantization (same law as Pe.Revit.Space.Tri.IsDegenerate).
            if (Vector3.Cross(b - a, c - a).LengthSquared() < 1e-12f) {
                this.C.DegenerateTriangles++;
                return;
            }
            if (this.OutCount + 3 > this.Out.Length) Array.Resize(ref this.Out, this.Out.Length * 2);
            this.Out[this.OutCount++] = a;
            this.Out[this.OutCount++] = b;
            this.Out[this.OutCount++] = c;
        }
    }

    private sealed class ChunkIndex {
        public int[] Ids = new int[4096];
        public long[] Packed = new long[4096];
        public int Count;
        public readonly List<ProductRec> Products = [];
        public readonly List<int> UnitAssignments = [];
        public readonly List<long> RelVoids = [];
        public readonly List<long> RelAggregates = [];
        public readonly long[] Unsupported = new long[UnsupportedNames.Length];
        public long Records, ShapeDefs, Malformed;
        public int MaxId;

        public void Add(int id, long packed) {
            if (this.Count == this.Ids.Length) {
                Array.Resize(ref this.Ids, this.Count * 2);
                Array.Resize(ref this.Packed, this.Count * 2);
            }
            this.Ids[this.Count] = id;
            this.Packed[this.Count++] = packed;
            if (id > this.MaxId) this.MaxId = id;
        }
    }

    private readonly byte* _p;
    private readonly long _len;
    private readonly string _fileSha256;
    private long[] _table = [];
    private double _feet = 1.0 / MetersPerFoot;
    private readonly ConcurrentDictionary<int, Frame3?> _placements = new();
    private HashSet<int> _voidedProducts = [];

    public IfcSession(byte* p, long len, string fileSha256) {
        this._p = p;
        this._len = len;
        this._fileSha256 = fileSha256;
    }

    public IfcReadResult Run(int threads, int chunkBytes) {
        if (threads <= 0) threads = Environment.ProcessorCount;
        var options = new ParallelOptions { MaxDegreeOfParallelism = threads };
        var clock = Stopwatch.StartNew();

        // Pass 1: slice file at record boundaries and index known entity types in parallel.
        var chunkCount = ClampInt(this._len / Math.Max(1, chunkBytes), 1, threads * 8);
        var cuts = new long[chunkCount + 1];
        cuts[chunkCount] = this._len;
        for (var i = 1; i < chunkCount; i++) cuts[i] = Math.Max(cuts[i - 1], this.NextRecordStart(this._len / chunkCount * i));
        var chunks = new ChunkIndex[chunkCount];
        Parallel.For(0, chunkCount, options, c => chunks[c] = this.IndexChunk(cuts[c], cuts[c + 1]));

        var maxId = 0;
        foreach (var c in chunks)
            if (c.MaxId > maxId) maxId = c.MaxId;
        if (maxId > MaxDenseId)
            throw new NotSupportedException($"IFC record ids reach #{maxId}; the dense id table stops at #{MaxDenseId}.");
        this._table = new long[maxId + 1];
        foreach (var c in chunks)
            for (var i = 0; i < c.Count; i++) this._table[c.Ids[i]] = c.Packed[i];

        var unit = this.ResolveLengthUnit(chunks.SelectMany(c => c.UnitAssignments));
        this._feet = unit.Feet;
        this._voidedProducts = this.ResolveVoidedProducts(chunks);
        var indexSeconds = clock.Elapsed.TotalSeconds;

        // Pass 2: resolve each product into source-local feet triangles or an explicit skipped record.
        var products = chunks.SelectMany(c => c.Products).ToArray();
        var built = new IfcElement?[products.Length];
        var skipped = new IfcSkippedElement?[products.Length];
        var total = new Counters();
        Parallel.For(0, products.Length, options, () => new Scratch(),
            (i, _, s) => {
                built[i] = this.BuildElement(products[i], s, out skipped[i]);
                return s;
            },
            s => { lock (total) total.Add(s.C); });

        // Guard against duplicate GlobalIds across physical products: never overwrite silently.
        var elements = new List<IfcElement>(products.Length);
        var skippedList = new List<IfcSkippedElement>();
        foreach (var sk in skipped)
            if (sk is not null) skippedList.Add(sk);

        var seenGlobalIds = new HashSet<string>(StringComparer.Ordinal);
        var dupGlobalIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var e in built) {
            if (e is null) continue;
            if (!seenGlobalIds.Add(e.GlobalId)) dupGlobalIds.Add(e.GlobalId);
        }

        long duplicateCount = 0;
        var bounds = Aabb.Empty;
        long triangles = 0;
        foreach (var e in built) {
            if (e is null) continue;
            if (dupGlobalIds.Contains(e.GlobalId)) {
                duplicateCount++;
                skippedList.Add(new IfcSkippedElement(e.StepId, e.GlobalId, e.IfcClass, e.Category, IfcSkipReason.DuplicateGlobalId));
                continue;
            }
            elements.Add(e);
            bounds = bounds.Union(e.LocalBox);
            triangles += e.TriangleCount;
        }

        var unsupported = new SortedDictionary<string, long>(StringComparer.Ordinal);
        for (var i = 0; i < UnsupportedNames.Length; i++) {
            var n = chunks.Sum(c => c.Unsupported[i]);
            if (n > 0) unsupported[UnsupportedNames[i]] = n;
        }
        if (total.UnrecognisedItems > 0) unsupported[UnrecognisedItem] = total.UnrecognisedItems;
        if (total.NonPolyLoopBounds > 0) unsupported[NonPolyLoopBound] = total.NonPolyLoopBounds;

        return new IfcReadResult {
            Identity = new IfcSourceIdentity(this._fileSha256, this._len, this.ReadSchema(), unit.Name, unit.Feet, unit.Resolved),
            Elements = elements.ToArray(),
            SkippedElements = skippedList.ToArray(),
            TriangleCount = triangles,
            LocalBounds = bounds,
            RecordCount = chunks.Sum(c => c.Records),
            MalformedRecords = chunks.Sum(c => c.Malformed),
            UnsupportedGeometryCounts = unsupported,
            UnclaimedShapeCount = Math.Max(0, chunks.Sum(c => c.ShapeDefs) - total.ClaimedShapes),
            ProductsWithoutRepresentation = total.NoRepresentation,
            NonPhysicalProductsSkipped = total.NonPhysical,
            ProductsWithoutTriangles = total.NoTriangles,
            ProductsWithUnresolvedPlacement = total.UnresolvedPlacement,
            MalformedProducts = total.Malformed,
            NonBodyRepresentationsSkipped = total.NonBodyReps,
            DuplicateGlobalIdCount = duplicateCount,
            DegenerateTrianglesSkipped = total.DegenerateTriangles,
            ConvexNgonsTriangulated = total.ConvexNgons,
            ConcaveNgonsEarClipped = total.ConcaveNgons,
            FallbackFanNgons = total.FallbackFanNgons,
            FacesWithVoidsTriangulated = total.FacesWithVoidsTriangulated,
            FacesWithVoidsOuterOnly = total.FacesWithVoidsOuterOnly,
            ProductsAffectedByVoids = total.VoidedProducts,
            IndexSeconds = indexSeconds,
            ResolveSeconds = clock.Elapsed.TotalSeconds - indexSeconds,
        };
    }

    /// <summary>Finds every product directly referenced by <c>IFCRELVOIDSELEMENT</c> plus all transitive
    /// aggregated children via <c>IFCRELAGGREGATES</c> (e.g. <c>IfcBuildingElementPart</c> wall layers).</summary>
    private HashSet<int> ResolveVoidedProducts(ChunkIndex[] chunks) {
        var voided = new HashSet<int>();
        foreach (var c in chunks) {
            foreach (var args in c.RelVoids) {
                // IfcRelVoidsElement(GlobalId, OwnerHistory, Name, Description, RelatingBuildingElement, RelatedOpeningElement)
                var pos = args;
                if (this.Next(ref pos) && this.Next(ref pos) && this.Next(ref pos) && this.Next(ref pos)
                    && this.PeekRef(pos, out var hostId)) {
                    voided.Add(hostId);
                }
            }
        }
        if (voided.Count == 0) return voided;

        // Propagate parent openings down through IfcRelAggregates(GlobalId, OwnerHistory, Name, Description, RelatingObject, RelatedObjects).
        var children = new Dictionary<int, List<int>>();
        foreach (var c in chunks) {
            foreach (var args in c.RelAggregates) {
                var pos = args;
                if (!this.Next(ref pos) || !this.Next(ref pos) || !this.Next(ref pos) || !this.Next(ref pos)
                    || !this.PeekRef(pos, out var parentId) || !this.Next(ref pos) || !this.Open(ref pos))
                    continue;
                while (this.NextRef(ref pos, out var childId)) {
                    if (!children.TryGetValue(parentId, out var list)) children[parentId] = list = [];
                    list.Add(childId);
                }
            }
        }
        var queue = new Queue<int>(voided);
        while (queue.Count > 0) {
            var cur = queue.Dequeue();
            if (!children.TryGetValue(cur, out var kids)) continue;
            foreach (var kid in kids)
                if (voided.Add(kid)) queue.Enqueue(kid);
        }
        return voided;
    }

    // ---- Pass 1: record index -------------------------------------------------------------------------------------

    private ReadOnlySpan<byte> Window(long from) => new(this._p + from, (int)Math.Min(this._len - from, 1 << 30));

    private long NextRecordStart(long target) {
        var pos = target;
        while (pos < this._len) {
            var i = this.Window(pos).IndexOf((byte)'\n');
            if (i < 0) return this._len;
            var newline = pos + i;
            var before = newline - 1;
            while (before >= 0 && this._p[before] <= (byte)' ') before--;
            var after = newline + 1;
            while (after < this._len && this._p[after] <= (byte)' ') after++;
            if (before >= 0 && this._p[before] == (byte)';' && after < this._len && this._p[after] == (byte)'#') return after;
            pos = newline + 1;
        }
        return this._len;
    }

    private long RecordEnd(long from) {
        var q = from;
        while (q < this._len) {
            var window = this.Window(q);
            var i = window.IndexOfAny((byte)';', (byte)'\'');
            if (i < 0) { q += window.Length; continue; }
            q += i;
            if (this._p[q] == (byte)';') return q;
            q++;
            while (true) {
                if (q >= this._len) return -1;
                window = this.Window(q);
                var j = window.IndexOf((byte)'\'');
                if (j < 0) { q += window.Length; continue; }
                q += j + 1;
                break;
            }
        }
        return -1;
    }

    private ChunkIndex IndexChunk(long start, long end) {
        var index = new ChunkIndex();
        var pos = start;
        while (pos < end) {
            var b = this._p[pos];
            if (b <= (byte)' ') { pos++; continue; }
            var scanFrom = pos;
            var kind = 0;
            long id = 0, args = 0;
            if (b == (byte)'#') {
                var q = pos + 1;
                while (q < end && (uint)(this._p[q] - '0') <= 9 && id <= int.MaxValue) id = (id * 10) + (this._p[q++] - '0');
                while (q < end && this._p[q] <= (byte)' ') q++;
                if (q < end && this._p[q] == (byte)'=') {
                    q++;
                    while (q < end && this._p[q] <= (byte)' ') q++;
                    var hash = 14695981039346656037UL;
                    while (q < end) {
                        var c = this._p[q];
                        if (c == (byte)'(' || c <= (byte)' ' || c == (byte)';') break;
                        hash = (hash ^ c) * 1099511628211UL;
                        q++;
                    }
                    while (q < end && this._p[q] <= (byte)' ') q++;
                    if (q < end && this._p[q] == (byte)'(' && id > 0 && id <= int.MaxValue && KindByHash.TryGetValue(hash, out var known)) {
                        kind = known;
                        args = q + 1;
                    }
                    scanFrom = q;
                }
                index.Records++;
            }

            var recordEnd = this.RecordEnd(scanFrom);
            if (recordEnd < 0) {
                if (b == (byte)'#') index.Malformed++;
                break;
            }
            pos = recordEnd + 1;
            if (kind == 0) continue;

            var sub = kind >> 8;
            switch ((Kind)(kind & 0xFF)) {
                case Kind.Product:
                    index.Products.Add(new ProductRec((int)id, args, sub));
                    break;
                case Kind.Unsupported:
                    index.Unsupported[sub]++;
                    index.Add((int)id, ((long)Kind.Unsupported << 56) | args);
                    break;
                case Kind.RelVoidsElement:
                    index.Unsupported[sub]++;
                    index.RelVoids.Add(args);
                    break;
                case Kind.RelAggregates:
                    index.RelAggregates.Add(args);
                    break;
                case Kind.ProductDefinitionShape:
                    index.ShapeDefs++;
                    goto default;
                case Kind.UnitAssignment:
                    index.UnitAssignments.Add((int)id);
                    goto default;
                default:
                    index.Add((int)id, ((long)(kind & 0xFF) << 56) | args);
                    break;
            }
        }
        return index;
    }

    private string ReadSchema() {
        if (this._len == 0) return "unknown";
        var head = new ReadOnlySpan<byte>(this._p, (int)Math.Min(this._len, 1 << 16));
        var at = head.IndexOf("FILE_SCHEMA"u8);
        if (at < 0) return "unknown";
        var rest = head[at..];
        var open = rest.IndexOf((byte)'\'');
        if (open < 0) return "unknown";
        var start = at + open + 1;
        var tail = head[start..];
        var close = tail.IndexOf((byte)'\'');
        return close < 0 ? "unknown" : Encoding.ASCII.GetString(this._p + start, close);
    }

    // ---- Argument cursor ------------------------------------------------------------------------------------------

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private void Ws(ref long pos) {
        while (pos < this._len && this._p[pos] <= (byte)' ') pos++;
    }

    private void SkipArg(ref long pos) {
        var depth = 0;
        while (pos < this._len) {
            var c = this._p[pos];
            if (c == (byte)'\'') {
                pos++;
                while (pos < this._len) {
                    if (this._p[pos] == (byte)'\'') {
                        if (pos + 1 < this._len && this._p[pos + 1] == (byte)'\'') { pos += 2; continue; }
                        pos++;
                        break;
                    }
                    pos++;
                }
                continue;
            }
            if (c == (byte)'(') depth++;
            else if (c == (byte)')') { if (depth == 0) return; depth--; }
            else if ((c == (byte)',' && depth == 0) || c == (byte)';') return;
            pos++;
        }
    }

    private bool Next(ref long pos) {
        this.SkipArg(ref pos);
        if (pos >= this._len || this._p[pos] != (byte)',') return false;
        pos++;
        return true;
    }

    private bool Comma(ref long pos) {
        this.Ws(ref pos);
        if (pos >= this._len || this._p[pos] != (byte)',') return false;
        pos++;
        return true;
    }

    private bool Open(ref long pos) {
        this.Ws(ref pos);
        if (pos >= this._len || this._p[pos] != (byte)'(') return false;
        pos++;
        return true;
    }

    private bool PeekRef(long pos, out int id) {
        this.Ws(ref pos);
        id = 0;
        return pos < this._len && this._p[pos] == (byte)'#' && this.NextRef(ref pos, out id);
    }

    private bool NextRef(ref long pos, out int id) {
        while (pos < this._len) {
            var c = this._p[pos];
            if (c == (byte)'#') {
                pos++;
                long v = 0;
                while (pos < this._len && (uint)(this._p[pos] - '0') <= 9 && v <= int.MaxValue)
                    v = (v * 10) + (this._p[pos++] - '0');
                if (v <= 0 || v > int.MaxValue) { id = 0; return false; }
                id = (int)v;
                return true;
            }
            if (c == (byte)')' || c == (byte)';') { id = 0; return false; }
            if (c <= (byte)' ' || c == (byte)',') { pos++; continue; }
            this.SkipArg(ref pos);
        }
        id = 0;
        return false;
    }

    private bool NextInt(ref long pos, out int value) {
        while (pos < this._len) {
            var c = this._p[pos];
            if ((uint)(c - '0') <= 9) {
                var v = 0;
                do {
                    v = (v * 10) + (c - '0');
                    pos++;
                    if (pos >= this._len) break;
                    c = this._p[pos];
                } while ((uint)(c - '0') <= 9);
                value = v;
                return true;
            }
            if (c <= (byte)' ' || c == (byte)',') { pos++; continue; }
            if (c == (byte)')') pos++;
            value = 0;
            return false;
        }
        value = 0;
        return false;
    }

    private bool Real(ref long pos, out double value) {
        this.Ws(ref pos);
        if (pos >= this._len
            || !Utf8Parser.TryParse(new ReadOnlySpan<byte>(this._p + pos, (int)Math.Min(this._len - pos, 64)), out value, out var used)
            || !IsFinite(value)) {
            value = 0;
            return false;
        }
        pos += used;
        return true;
    }

    private bool PeekStringSpan(long pos, out long start, out int length) {
        start = 0;
        length = 0;
        this.Ws(ref pos);
        if (pos >= this._len || this._p[pos] != (byte)'\'') return false;
        start = ++pos;
        while (pos < this._len) {
            if (this._p[pos] == (byte)'\'') {
                if (pos + 1 < this._len && this._p[pos + 1] == (byte)'\'') { pos += 2; continue; }
                length = checked((int)(pos - start));
                return true;
            }
            pos++;
        }
        return false;
    }

    private ReadOnlySpan<byte> PeekStringBytes(long pos) =>
        this.PeekStringSpan(pos, out var start, out var len) ? new ReadOnlySpan<byte>(this._p + start, len) : default;

    private string? PeekString(long pos) =>
        this.PeekStringSpan(pos, out var start, out var len)
            ? Encoding.UTF8.GetString(this._p + start, len).Replace("''", "'")
            : null;

    private string PeekEnum(long pos) {
        this.Ws(ref pos);
        if (pos >= this._len || this._p[pos] != (byte)'.') return "";
        var start = ++pos;
        while (pos < this._len && this._p[pos] != (byte)'.' && this._p[pos] != (byte)';') pos++;
        return pos < this._len && this._p[pos] == (byte)'.'
            ? Encoding.ASCII.GetString(this._p + start, checked((int)(pos - start)))
            : "";
    }

    private long Find(int id, Kind kind) {
        if ((uint)id >= (uint)this._table.Length) return -1;
        var entry = this._table[id];
        return (Kind)(entry >>> 56) == kind ? entry & OffsetMask : -1;
    }

    private Kind KindOf(int id, out long args) {
        var entry = (uint)id < (uint)this._table.Length ? this._table[id] : 0;
        args = entry & OffsetMask;
        return (Kind)(entry >>> 56);
    }

    // ---- Units and placements -------------------------------------------------------------------------------------

    private (double Feet, string Name, bool Resolved) ResolveLengthUnit(IEnumerable<int> unitAssignments) {
        foreach (var assignment in unitAssignments) {
            var pos = this.Find(assignment, Kind.UnitAssignment);
            if (pos < 0 || !this.Open(ref pos)) continue;
            while (this.NextRef(ref pos, out var unitId)) {
                if (this.TryResolveLengthUnitEntity(unitId, 0, out var meters, out var name) && meters > 0 && IsFinite(meters))
                    return (meters / MetersPerFoot, name, true);
            }
        }
        return (1.0 / MetersPerFoot, "UNRESOLVED", false);
    }

    private bool TryResolveLengthUnitEntity(int unitId, int depth, out double metersPerUnit, out string name) {
        metersPerUnit = 0;
        name = "";
        if (depth > 8) return false;
        var kind = this.KindOf(unitId, out var a);
        if (kind == Kind.SiUnit) {
            // IFCSIUNIT(Dimensions, UnitType, Prefix, Name)
            if (!this.Next(ref a) || this.PeekEnum(a) != "LENGTHUNIT" || !this.Next(ref a)) return false;
            var prefix = this.PeekEnum(a);
            if (!this.Next(ref a) || this.PeekEnum(a) != "METRE" || SiPrefix(prefix) is not { } scale) return false;
            metersPerUnit = scale;
            name = prefix.Length == 0 ? "METRE" : prefix + " METRE";
            return true;
        }
        if (kind == Kind.ConversionBasedUnit) {
            // IFCCONVERSIONBASEDUNIT(Dimensions, UnitType, Name, ConversionFactor)
            if (!this.Next(ref a) || this.PeekEnum(a) != "LENGTHUNIT" || !this.Next(ref a)) return false;
            var unitName = this.PeekString(a)?.Trim();
            if (string.IsNullOrWhiteSpace(unitName) || !this.Next(ref a)) return false;
            if (!this.PeekRef(a, out var measureId)) return false;
            var mPos = this.Find(measureId, Kind.MeasureWithUnit);
            if (mPos < 0) return false;
            // IFCMEASUREWITHUNIT(ValueComponent, UnitComponent)
            // ValueComponent is usually a typed select such as IFCLENGTHMEASURE(0.3048) or a bare real.
            if (!this.ReadSelectReal(mPos, out var factor) || factor <= 0 || !IsFinite(factor)) return false;
            if (!this.Next(ref mPos) || !this.PeekRef(mPos, out var baseUnitId)) return false;
            if (!this.TryResolveLengthUnitEntity(baseUnitId, depth + 1, out var baseMeters, out _)) return false;
            metersPerUnit = factor * baseMeters;
            name = unitName!.ToUpperInvariant();
            return metersPerUnit > 0 && IsFinite(metersPerUnit);
        }
        return false;
    }

    /// <summary>Reads either a bare real or a STEP typed measure select like <c>IFCLENGTHMEASURE(0.3048)</c>.</summary>
    private bool ReadSelectReal(long pos, out double value) {
        this.Ws(ref pos);
        if (pos >= this._len) { value = 0; return false; }
        var c = this._p[pos];
        if ((c >= (byte)'A' && c <= (byte)'Z') || (c >= (byte)'a' && c <= (byte)'z')) {
            while (pos < this._len && this._p[pos] != (byte)'(' && this._p[pos] != (byte)';' && this._p[pos] != (byte)',') pos++;
            if (!this.Open(ref pos)) { value = 0; return false; }
        }
        return this.Real(ref pos, out value);
    }

    private static double? SiPrefix(string prefix) => prefix switch {
        "" => 1, "EXA" => 1e18, "PETA" => 1e15, "TERA" => 1e12, "GIGA" => 1e9, "MEGA" => 1e6, "KILO" => 1e3, "HECTO" => 1e2,
        "DECA" => 10, "DECI" => 0.1, "CENTI" => 0.01, "MILLI" => 0.001, "MICRO" => 1e-6, "NANO" => 1e-9, "PICO" => 1e-12,
        "FEMTO" => 1e-15, "ATTO" => 1e-18, _ => null
    };

    private bool Coords(int id, Kind kind, out Vec3 value) {
        value = default;
        var pos = this.Find(id, kind);
        if (pos < 0 || !this.Open(ref pos) || !this.Real(ref pos, out var x) || !this.Comma(ref pos) || !this.Real(ref pos, out var y)) return false;
        var z = 0.0;
        if (this.Comma(ref pos) && !this.Real(ref pos, out z)) return false;
        this.Ws(ref pos);
        value = new Vec3(x, y, z);
        return pos < this._len && this._p[pos] == (byte)')';
    }

    private Frame3? Axis2Placement(int id) {
        var pos = this.Find(id, Kind.Axis2Placement3D);
        if (pos < 0 || !this.PeekRef(pos, out var location) || !this.Coords(location, Kind.CartesianPoint, out var origin)) return null;
        Vec3 z = Vec3.UnitZ, reference = Vec3.UnitX;
        if (this.Next(ref pos)) {
            if (this.PeekRef(pos, out var axis) && !this.Coords(axis, Kind.Direction, out z)) return null;
            if (this.Next(ref pos) && this.PeekRef(pos, out var refDirection) && !this.Coords(refDirection, Kind.Direction, out reference)) return null;
        }
        if (z.Length <= 1e-12) return null;
        z = z.Normalized();
        var x = reference - (z * reference.Dot(z));
        if (x.Length <= 1e-12) return null;
        x = x.Normalized();
        return new Frame3(origin, x, z.Cross(x), z);
    }

    private Frame3? Placement(int id, int depth) {
        if (this._placements.TryGetValue(id, out var known)) return known;
        Frame3? resolved = null;
        var pos = this.Find(id, Kind.LocalPlacement);
        if (pos >= 0 && depth < 256) {
            var parent = this.PeekRef(pos, out var parentId) ? this.Placement(parentId, depth + 1) : Frame3.Identity;
            if (parent is { } pFrame && this.Next(ref pos) && this.PeekRef(pos, out var relative) && this.Axis2Placement(relative) is { } local)
                resolved = pFrame.Compose(local);
        }
        this._placements[id] = resolved;
        return resolved;
    }

    // ---- Pass 2: products to source-local feet triangles ----------------------------------------------------------

    private IfcElement? BuildElement(ProductRec rec, Scratch s, out IfcSkippedElement? skipped) {
        skipped = null;
        var (ifcClass, category, heightRole) = ProductClasses[rec.Class];
        var pos = rec.Args;
        var globalId = this.PeekString(pos);
        for (var i = 0; i < 5; i++)
            if (!this.Next(ref pos)) {
                s.C.Malformed++;
                if (category is not null) skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
                return null;
            }
        var placed = this.PeekRef(pos, out var placementId);
        if (!this.Next(ref pos)) {
            s.C.Malformed++;
            if (category is not null) skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        if (!this.PeekRef(pos, out var shapeId)) { s.C.NoRepresentation++; return null; }
        var shape = this.Find(shapeId, Kind.ProductDefinitionShape);
        if (shape < 0 || string.IsNullOrWhiteSpace(globalId)) {
            s.C.Malformed++;
            if (category is not null) skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        s.C.ClaimedShapes++;
        if (category is null) { s.C.NonPhysical++; return null; }

        var placement = placed ? this.Placement(placementId, 0) : Frame3.Identity;
        if (placement is not { } frame) {
            s.C.UnresolvedPlacement++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.UnresolvedPlacement);
            return null;
        }

        s.OutCount = 0;
        s.Bad = false;
        s.HitUnsupported = false;
        s.Approximated = false;

        if (this._voidedProducts.Contains(rec.Id)) {
            s.HitUnsupported = true;
            s.C.VoidedProducts++;
        }

        if (!this.Next(ref shape) || !this.Next(ref shape) || !this.Open(ref shape)) {
            s.C.Malformed++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        var rootAffine = Affine3.FromFrame(frame);
        while (this.NextRef(ref shape, out var representationId)) {
            var rep = this.Find(representationId, Kind.ShapeRepresentation);
            if (rep < 0 || !this.Next(ref rep)) { s.C.UnrecognisedItems++; s.HitUnsupported = true; continue; }
            var identifier = this.PeekStringBytes(rep);
            if (!identifier.IsEmpty && !identifier.SequenceEqual("Body"u8) && !identifier.SequenceEqual("Facetation"u8)) {
                s.C.NonBodyReps++;
                continue;
            }
            if (!this.Next(ref rep) || !this.Next(ref rep) || !this.Open(ref rep)) { s.Bad = true; continue; }
            this.ReadRepresentationItems(rep, rootAffine, s, 0);
        }

        if (s.Bad) {
            s.C.Malformed++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        if (s.OutCount == 0) {
            s.C.NoTriangles++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category,
                s.HitUnsupported ? IfcSkipReason.UnsupportedGeometry : IfcSkipReason.EmptyBody);
            return null;
        }

        var vertices = s.Out.AsSpan(0, s.OutCount).ToArray();
        var box = ComputeBounds(vertices);
        if (!BoxCoverage.IsValid(box)) {
            s.C.Malformed++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        return new IfcElement(rec.Id, globalId!, ifcClass, category, heightRole, vertices, box, s.Approximated, s.HitUnsupported);
    }

    private void ReadRepresentationItems(long repItemsPos, Affine3 placement, Scratch s, int mapDepth) {
        while (this.NextRef(ref repItemsPos, out var itemId)) {
            switch (this.KindOf(itemId, out var item)) {
                case Kind.PolygonalFaceSet: this.PolygonalFaceSet(item, placement, s); break;
                case Kind.TriangulatedFaceSet: this.TriangulatedFaceSet(item, placement, s); break;
                case Kind.FacetedBrep: this.FacetedBrep(item, placement, s); break;
                case Kind.ShellBasedSurfaceModel: this.ShellBasedSurfaceModel(item, placement, s); break;
                case Kind.FaceBasedSurfaceModel: this.FaceBasedSurfaceModel(item, placement, s); break;
                case Kind.MappedItem: this.MappedItem(item, placement, s, mapDepth); break;
                case Kind.Unsupported: s.HitUnsupported = true; break;
                default: s.C.UnrecognisedItems++; s.HitUnsupported = true; break;
            }
        }
    }

    private Affine3? CartesianTransform(int id) {
        var kind = this.KindOf(id, out var pos);
        if (kind is not (Kind.CartesianTransform3D or Kind.CartesianTransform3DNonUniform)) return null;
        // IfcCartesianTransformationOperator3D(Axis1, Axis2, LocalOrigin, Scale, Axis3 [, Scale2, Scale3])
        Vec3 u1 = Vec3.UnitX, u2 = Vec3.UnitY, u3 = Vec3.UnitZ, origin = default;
        var hasA1 = this.PeekRef(pos, out var a1Id);
        if (hasA1 && !this.Coords(a1Id, Kind.Direction, out u1)) return null;
        if (!this.Next(ref pos)) return null;
        var hasA2 = this.PeekRef(pos, out var a2Id);
        if (hasA2 && !this.Coords(a2Id, Kind.Direction, out u2)) return null;
        if (!this.Next(ref pos)) return null;
        if (this.PeekRef(pos, out var origId) && !this.Coords(origId, Kind.CartesianPoint, out origin)) return null;
        double sx = 1.0, sy = 1.0, sz = 1.0;
        var hasA3 = false;
        if (this.Next(ref pos)) {
            if (this.Real(ref pos, out var s1)) { sx = s1; sy = s1; sz = s1; }
            if (this.Next(ref pos)) {
                hasA3 = this.PeekRef(pos, out var a3Id);
                if (hasA3 && !this.Coords(a3Id, Kind.Direction, out u3)) return null;
                if (kind == Kind.CartesianTransform3DNonUniform) {
                    if (this.Next(ref pos) && this.Real(ref pos, out var s2)) sy = s2;
                    if (this.Next(ref pos) && this.Real(ref pos, out var s3)) sz = s3;
                }
            }
        }
        if (Math.Abs(sx) <= 1e-12 || Math.Abs(sy) <= 1e-12 || Math.Abs(sz) <= 1e-12) return null;
        // IFC Gram-Schmidt derivation per IFC2x3/IFC4 IfcBaseAxis(3, Axis1, Axis2, Axis3):
        if (!hasA3) u3 = Vec3.UnitZ;
        if (u3.Length <= 1e-12) return null;
        u3 = u3.Normalized();
        if (!hasA1) u1 = Math.Abs(u3.Dot(Vec3.UnitX)) < 0.999 ? Vec3.UnitX : Vec3.UnitY;
        var x = u1 - (u3 * u1.Dot(u3));
        if (x.Length <= 1e-12) return null;
        x = x.Normalized();
        var y = u3.Cross(x);
        if (hasA2) {
            var yProj = u2 - (u3 * u2.Dot(u3)) - (x * u2.Dot(x));
            if (yProj.Length > 1e-12 && yProj.Dot(y) < 0) y = y * -1.0;
        }
        var vx = x * sx;
        var vy = y * sy;
        var vz = u3 * sz;
        return new Affine3(origin, vx, vy, vz, vx.Cross(vy).Dot(vz) < 0);
    }

    private void MappedItem(long pos, Affine3 placement, Scratch s, int mapDepth) {
        if (mapDepth >= 16) { s.HitUnsupported = true; return; }
        // IfcMappedItem(MappingSource, MappingTarget)
        if (!this.PeekRef(pos, out var mapId)) { s.Bad = true; return; }
        var mapPos = this.Find(mapId, Kind.RepresentationMap);
        if (mapPos < 0) { s.HitUnsupported = true; return; }

        var target = Affine3.Identity;
        if (this.Next(ref pos) && this.PeekRef(pos, out var targetId)) {
            if (this.CartesianTransform(targetId) is not { } t) { s.HitUnsupported = true; return; }
            target = t;
        }

        // IfcRepresentationMap(MappingOrigin, MappedRepresentation)
        var mapOrigin = Affine3.Identity;
        if (this.PeekRef(mapPos, out var originId)) {
            if (this.Axis2Placement(originId) is not { } f) { s.HitUnsupported = true; return; }
            mapOrigin = Affine3.FromFrame(f);
        }
        if (!this.Next(ref mapPos) || !this.PeekRef(mapPos, out var mappedRepId)) { s.Bad = true; return; }
        var rep = this.Find(mappedRepId, Kind.ShapeRepresentation);
        if (rep < 0 || !this.Next(ref rep) || !this.Next(ref rep) || !this.Next(ref rep) || !this.Open(ref rep)) {
            s.HitUnsupported = true;
            return;
        }

        // Mapped transform order per IFC spec: placement * MappingTarget * MappingOrigin
        var combined = placement.Compose(target).Compose(mapOrigin);
        this.ReadRepresentationItems(rep, combined, s, mapDepth + 1);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private Vector3 ToLocalFeet(Affine3 placement, double x, double y, double z) {
        if (!placement.IsIdentity) {
            var p = placement.Point(new Vec3(x, y, z));
            x = p.X; y = p.Y; z = p.Z;
        }
        return new Vector3((float)(x * this._feet), (float)(y * this._feet), (float)(z * this._feet));
    }

    private bool PointList(int id, Affine3 placement, Scratch s) {
        var pos = this.Find(id, Kind.PointList3D);
        s.PointCount = 0;
        if (pos < 0 || !this.Open(ref pos)) return false;
        while (pos < this._len) {
            var c = this._p[pos];
            if (c <= (byte)' ' || c == (byte)',') { pos++; continue; }
            if (c != (byte)'(') return c == (byte)')';
            pos++;
            if (!this.Real(ref pos, out var x) || !this.Comma(ref pos) || !this.Real(ref pos, out var y) || !this.Comma(ref pos)
                || !this.Real(ref pos, out var z)) return false;
            this.Ws(ref pos);
            if (pos >= this._len || this._p[pos] != (byte)')') return false;
            pos++;
            s.AddPoint(this.ToLocalFeet(placement, x, y, z));
        }
        return false;
    }

    private bool IndexList(long pos, Scratch s) {
        s.PnCount = 0;
        if (!this.Open(ref pos)) return false;
        while (this.NextInt(ref pos, out var v)) {
            if (s.PnCount == s.Pn.Length) Array.Resize(ref s.Pn, s.Pn.Length * 2);
            s.Pn[s.PnCount++] = v;
        }
        return true;
    }

    private void TriangulateIndexedFace(ref long pos, bool remap, bool flipWinding, Scratch s) {
        var n = 0;
        Vector3 v0 = default, v1 = default, v2 = default;
        while (this.NextInt(ref pos, out var index)) {
            if (remap) {
                if ((uint)(index - 1) >= (uint)s.PnCount) { s.Bad = true; continue; }
                index = s.Pn[index - 1];
            }
            if ((uint)(index - 1) >= (uint)s.PointCount) { s.Bad = true; continue; }
            var v = s.Points[index - 1];
            if (n == 0) v0 = v;
            else if (n == 1) v1 = v;
            else if (n == 2) v2 = v;
            else {
                if (n == 3) {
                    s.EnsurePolyCapacity(4);
                    s.Poly[0] = v0; s.Poly[1] = v1; s.Poly[2] = v2;
                }
                s.EnsurePolyCapacity(n + 1);
                s.Poly[n] = v;
            }
            n++;
        }
        if (n < 3) { s.Bad = true; return; }
        if (n == 3) { EmitOriented(s, v0, v1, v2, flipWinding); return; }
        TriangulatePolygon(s, n, flipWinding);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static void EmitOriented(Scratch s, Vector3 a, Vector3 b, Vector3 c, bool flipWinding) {
        if (flipWinding) s.Emit(a, c, b);
        else s.Emit(a, b, c);
    }

    /// <summary>Triangulates an n-gon (<paramref name="n" /> &gt; 3) in <c>s.Poly[0..n]</c>.
    /// Exact fan for convex polygons, 2D projected ear-clipping for simple concave polygons, and explicit
    /// approximate fallback fan only when a polygon is non-simple/self-intersecting.</summary>
    private static void TriangulatePolygon(Scratch s, int n, bool flipWinding) {
        var normal = ComputeNewellNormal(s.Poly, n);
        var normLenSq = normal.LengthSquared();
        if (normLenSq < 1e-20f) {
            s.C.DegenerateTriangles += n - 2;
            return;
        }

        // Fast exact check: is every turn consistent with Newell normal (convex)?
        var convex = true;
        for (var i = 0; i < n; i++) {
            var prev = s.Poly[(i + n - 1) % n];
            var curr = s.Poly[i];
            var next = s.Poly[(i + 1) % n];
            var cross = Vector3.Cross(curr - prev, next - curr);
            if (Vector3.Dot(cross, normal) < -1e-6f * (float)Math.Sqrt(normLenSq * cross.LengthSquared() + 1e-24f)) {
                convex = false;
                break;
            }
        }
        if (convex) {
            var first = s.Poly[0];
            for (var i = 1; i < n - 1; i++) EmitOriented(s, first, s.Poly[i], s.Poly[i + 1], flipWinding);
            s.C.ConvexNgons++;
            return;
        }

        ProjectLoop2D(s.Poly, n, normal, s.PolyX, s.PolyY, s.PolyIdx);
        if (EarClip2D(s, n, flipWinding)) {
            s.C.ConcaveNgons++;
            return;
        }

        // Non-simple / self-intersecting fallback: emit fan and flag as approximate.
        var anchor = s.Poly[0];
        for (var i = 1; i < n - 1; i++) EmitOriented(s, anchor, s.Poly[i], s.Poly[i + 1], flipWinding);
        s.C.FallbackFanNgons++;
        s.Approximated = true;
    }

    private static Vector3 ComputeNewellNormal(Vector3[] pts, int n) {
        var normal = Vector3.Zero;
        for (var i = 0; i < n; i++) {
            var curr = pts[i];
            var next = pts[(i + 1) % n];
            normal.X += (curr.Y - next.Y) * (curr.Z + next.Z);
            normal.Y += (curr.Z - next.Z) * (curr.X + next.X);
            normal.Z += (curr.X - next.X) * (curr.Y + next.Y);
        }
        return normal;
    }

    private static void ProjectLoop2D(Vector3[] pts, int n, Vector3 normal, float[] xs, float[] ys, int[] idx) {
        var ax = Math.Abs(normal.X);
        var ay = Math.Abs(normal.Y);
        var az = Math.Abs(normal.Z);
        if (az >= ax && az >= ay) {
            var flip = normal.Z < 0;
            for (var i = 0; i < n; i++) { xs[i] = flip ? -pts[i].X : pts[i].X; ys[i] = pts[i].Y; idx[i] = i; }
        } else if (ax >= ay) {
            var flip = normal.X < 0;
            for (var i = 0; i < n; i++) { xs[i] = flip ? -pts[i].Y : pts[i].Y; ys[i] = pts[i].Z; idx[i] = i; }
        } else {
            var flip = normal.Y < 0;
            for (var i = 0; i < n; i++) { xs[i] = flip ? -pts[i].Z : pts[i].Z; ys[i] = pts[i].X; idx[i] = i; }
        }
    }

    private static (float X, float Y) ProjectPoint2D(Vector3 p, Vector3 normal) {
        var ax = Math.Abs(normal.X);
        var ay = Math.Abs(normal.Y);
        var az = Math.Abs(normal.Z);
        if (az >= ax && az >= ay) return (normal.Z < 0 ? -p.X : p.X, p.Y);
        if (ax >= ay) return (normal.X < 0 ? -p.Y : p.Y, p.Z);
        return (normal.Y < 0 ? -p.Z : p.Z, p.X);
    }

    private static double SignedArea2D(List<(Vector3 P3, float X, float Y)> ring) {
        double area = 0;
        for (var i = 0; i < ring.Count; i++) {
            var a = ring[i];
            var b = ring[(i + 1) % ring.Count];
            area += ((double)a.X * b.Y) - ((double)b.X * a.Y);
        }
        return area * 0.5;
    }

    private static bool EarClip2D(Scratch s, int n, bool flipWinding) {
        var startOut = s.OutCount;
        var rem = n;
        var guard = rem * rem;
        while (rem > 3 && guard-- > 0) {
            var earFound = false;
            for (var i = 0; i < rem; i++) {
                var ia = s.PolyIdx[(i + rem - 1) % rem];
                var ib = s.PolyIdx[i];
                var ic = s.PolyIdx[(i + 1) % rem];
                var ax2 = s.PolyX[ia]; var ay2 = s.PolyY[ia];
                var bx2 = s.PolyX[ib]; var by2 = s.PolyY[ib];
                var cx2 = s.PolyX[ic]; var cy2 = s.PolyY[ic];
                var area2 = ((bx2 - ax2) * (cy2 - ay2)) - ((by2 - ay2) * (cx2 - ax2));
                if (area2 <= 1e-12f) continue;

                var containsOther = false;
                for (var j = 0; j < rem; j++) {
                    var ip = s.PolyIdx[j];
                    if (ip == ia || ip == ib || ip == ic) continue;
                    var px = s.PolyX[ip]; var py = s.PolyY[ip];
                    // Ignore duplicate bridge vertices sitting on the ear's own vertices.
                    if ((Math.Abs(px - ax2) < 1e-7f && Math.Abs(py - ay2) < 1e-7f)
                        || (Math.Abs(px - bx2) < 1e-7f && Math.Abs(py - by2) < 1e-7f)
                        || (Math.Abs(px - cx2) < 1e-7f && Math.Abs(py - cy2) < 1e-7f))
                        continue;
                    if (PointInTri2D(px, py, ax2, ay2, bx2, by2, cx2, cy2)) {
                        containsOther = true;
                        break;
                    }
                }
                if (containsOther) continue;

                EmitOriented(s, s.Poly[ia], s.Poly[ib], s.Poly[ic], flipWinding);
                for (var k = i; k < rem - 1; k++) s.PolyIdx[k] = s.PolyIdx[k + 1];
                rem--;
                earFound = true;
                break;
            }
            if (!earFound) break;
        }

        if (rem == 3) {
            EmitOriented(s, s.Poly[s.PolyIdx[0]], s.Poly[s.PolyIdx[1]], s.Poly[s.PolyIdx[2]], flipWinding);
            return true;
        }
        s.OutCount = startOut;
        return false;
    }

    /// <summary>Triangulates a planar polygon with one or more inner void loops via Eberly +X bridge-cut stitching
    /// followed by 2D ear-clipping. Falls back honestly to outer-only + <c>Approximated = true</c> on degenerate holes.</summary>
    private static void TriangulatePolygonWithHoles(Vector3[] outerPts, List<Vector3[]> holeLoops, bool flipWinding, Scratch s) {
        if (outerPts.Length < 3) { s.Bad = true; return; }
        var normal = ComputeNewellNormal(outerPts, outerPts.Length);
        if (normal.LengthSquared() < 1e-20f) {
            s.C.DegenerateTriangles += outerPts.Length - 2;
            return;
        }

        var combined = new List<(Vector3 P3, float X, float Y)>(outerPts.Length + holeLoops.Sum(h => h.Length + 2));
        foreach (var p in outerPts) {
            var (x, y) = ProjectPoint2D(p, normal);
            combined.Add((p, x, y));
        }
        var reversedOuter = false;
        if (SignedArea2D(combined) < 0) {
            combined.Reverse();
            reversedOuter = true;
        }

        var holes = new List<(List<(Vector3 P3, float X, float Y)> Ring, int RightIdx, float MaxX)>(holeLoops.Count);
        foreach (var hPts in holeLoops) {
            if (hPts.Length < 3) continue;
            var ring = new List<(Vector3 P3, float X, float Y)>(hPts.Length);
            foreach (var p in hPts) {
                var (x, y) = ProjectPoint2D(p, normal);
                ring.Add((p, x, y));
            }
            // Holes must be CW (negative signed area) relative to CCW outer polygon.
            if (SignedArea2D(ring) > 0) ring.Reverse();
            var rightIdx = 0;
            for (var i = 1; i < ring.Count; i++) {
                if (ring[i].X > ring[rightIdx].X || (ring[i].X == ring[rightIdx].X && ring[i].Y > ring[rightIdx].Y))
                    rightIdx = i;
            }
            holes.Add((ring, rightIdx, ring[rightIdx].X));
        }

        // Stitch rightmost hole first so bridges never cross unprocessed holes.
        holes.Sort((a, b) => b.MaxX.CompareTo(a.MaxX));

        var stitchedOk = true;
        foreach (var (hole, rightIdx, _) in holes) {
            var m = hole[rightIdx];
            var bridgeIdx = FindBridgeVertex(combined, m.X, m.Y);
            if (bridgeIdx < 0) { stitchedOk = false; break; }

            var next = new List<(Vector3 P3, float X, float Y)>(combined.Count + hole.Count + 2);
            for (var i = 0; i <= bridgeIdx; i++) next.Add(combined[i]);
            for (var k = 0; k < hole.Count; k++) next.Add(hole[(rightIdx + k) % hole.Count]);
            next.Add(m);
            next.Add(combined[bridgeIdx]);
            for (var i = bridgeIdx + 1; i < combined.Count; i++) next.Add(combined[i]);
            combined = next;
        }

        if (stitchedOk && combined.Count >= 3) {
            s.EnsurePolyCapacity(combined.Count);
            for (var i = 0; i < combined.Count; i++) {
                s.Poly[i] = combined[i].P3;
                s.PolyX[i] = combined[i].X;
                s.PolyY[i] = combined[i].Y;
                s.PolyIdx[i] = i;
            }
            if (EarClip2D(s, combined.Count, flipWinding ^ reversedOuter)) {
                s.C.FacesWithVoidsTriangulated++;
                return;
            }
        }

        // Honest fail-closed fallback: outer loop only, marked approximated.
        s.C.FacesWithVoidsOuterOnly++;
        s.Approximated = true;
        if (outerPts.Length == 3) {
            EmitOriented(s, outerPts[0], outerPts[1], outerPts[2], flipWinding);
        } else {
            s.EnsurePolyCapacity(outerPts.Length);
            Array.Copy(outerPts, s.Poly, outerPts.Length);
            TriangulatePolygon(s, outerPts.Length, flipWinding);
        }
    }

    private static int FindBridgeVertex(List<(Vector3 P3, float X, float Y)> poly, float mx, float my) {
        var n = poly.Count;
        var bestDist = float.PositiveInfinity;
        var bestEdgeStart = -1;
        var exactVertex = -1;

        for (var i = 0; i < n; i++) {
            var a = poly[i];
            var b = poly[(i + 1) % n];
            // Check exact vertex coincidence first.
            if (Math.Abs(a.Y - my) <= 1e-6f && a.X >= mx - 1e-6f) {
                var dx = a.X - mx;
                if (dx < bestDist) { bestDist = dx; exactVertex = i; bestEdgeStart = i; }
            }
            if ((a.Y <= my && b.Y > my) || (b.Y <= my && a.Y > my)) {
                var t = (my - a.Y) / (b.Y - a.Y);
                var ix = a.X + (t * (b.X - a.X));
                if (ix >= mx - 1e-6f) {
                    var dx = ix - mx;
                    if (dx < bestDist) { bestDist = dx; exactVertex = -1; bestEdgeStart = i; }
                }
            }
        }
        if (bestEdgeStart < 0) return -1;
        if (exactVertex >= 0) return exactVertex;

        var ixPt = mx + bestDist;
        var uIdx = bestEdgeStart;
        var vIdx = (bestEdgeStart + 1) % n;
        var pIdx = poly[uIdx].X >= poly[vIdx].X ? uIdx : vIdx;
        var p = poly[pIdx];

        // If any reflex vertex lies inside triangle (M, I, P), pick the one closest in angle to +X ray.
        var bestIdx = pIdx;
        var bestTan = float.PositiveInfinity;
        var bestDistSq = ((p.X - mx) * (p.X - mx)) + ((p.Y - my) * (p.Y - my));

        for (var i = 0; i < n; i++) {
            if (i == pIdx) continue;
            var r = poly[i];
            if (r.X < mx - 1e-7f) continue;
            // Reflex check on CCW polygon: cross(curr - prev, next - curr) < 0.
            var prev = poly[(i + n - 1) % n];
            var next = poly[(i + 1) % n];
            var turn = ((r.X - prev.X) * (next.Y - r.Y)) - ((r.Y - prev.Y) * (next.X - r.X));
            if (turn >= 1e-9f) continue;

            // Check triangle (M, I, P) in either orientation.
            var triArea = ((ixPt - mx) * (p.Y - my)) - (0f * (p.X - mx));
            var inside = triArea >= 0
                ? PointInTri2D(r.X, r.Y, mx, my, ixPt, my, p.X, p.Y)
                : PointInTri2D(r.X, r.Y, mx, my, p.X, p.Y, ixPt, my);
            if (!inside) continue;

            var dx = r.X - mx;
            var dy = Math.Abs(r.Y - my);
            var distSq = (dx * dx) + (dy * dy);
            var tan = dx > 1e-9f ? dy / dx : float.PositiveInfinity;
            if (tan < bestTan - 1e-6f || (Math.Abs(tan - bestTan) <= 1e-6f && distSq < bestDistSq)) {
                bestTan = tan;
                bestDistSq = distSq;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool PointInTri2D(float px, float py, float ax, float ay, float bx, float by, float cx, float cy) {
        var c1 = ((bx - ax) * (py - ay)) - ((by - ay) * (px - ax));
        var c2 = ((cx - bx) * (py - by)) - ((cy - by) * (px - bx));
        var c3 = ((ax - cx) * (py - cy)) - ((ay - cy) * (px - cx));
        return c1 >= -1e-9f && c2 >= -1e-9f && c3 >= -1e-9f;
    }

    private Vector3[]? ReadIndexedLoopPoints(ref long pos, bool remap, Scratch s) {
        var list = new List<Vector3>(8);
        while (this.NextInt(ref pos, out var index)) {
            if (remap) {
                if ((uint)(index - 1) >= (uint)s.PnCount) { s.Bad = true; continue; }
                index = s.Pn[index - 1];
            }
            if ((uint)(index - 1) >= (uint)s.PointCount) { s.Bad = true; continue; }
            list.Add(s.Points[index - 1]);
        }
        return list.Count >= 3 ? list.ToArray() : null;
    }

    private void PolygonalFaceSet(long pos, Affine3 placement, Scratch s) {
        if (!this.PeekRef(pos, out var points) || !this.PointList(points, placement, s) || !this.Next(ref pos) || !this.Next(ref pos)) {
            s.Bad = true;
            return;
        }
        var faces = pos;
        var remap = this.Next(ref pos) && this.IndexList(pos, s);
        if (!this.Open(ref faces)) { s.Bad = true; return; }
        while (this.NextRef(ref faces, out var faceId)) {
            var kind = this.KindOf(faceId, out var face);
            if (kind is not (Kind.IndexedFace or Kind.IndexedFaceWithVoids)) { s.Bad = true; continue; }
            if (kind == Kind.IndexedFace) {
                if (!this.Open(ref face)) { s.Bad = true; continue; }
                this.TriangulateIndexedFace(ref face, remap, placement.Reflected, s);
                continue;
            }
            // IfcIndexedPolygonalFaceWithVoids(CoordIndex, InnerCoordIndices)
            var innerArg = face;
            if (!this.Open(ref face)) { s.Bad = true; continue; }
            var outer = this.ReadIndexedLoopPoints(ref face, remap, s);
            if (outer is null) { s.Bad = true; continue; }
            var holes = new List<Vector3[]>();
            if (this.Next(ref innerArg) && this.Open(ref innerArg)) {
                while (innerArg < this._len) {
                    var c = this._p[innerArg];
                    if (c <= (byte)' ' || c == (byte)',') { innerArg++; continue; }
                    if (c != (byte)'(') break;
                    innerArg++;
                    if (this.ReadIndexedLoopPoints(ref innerArg, remap, s) is { } h) holes.Add(h);
                }
            }
            if (holes.Count > 0)
                TriangulatePolygonWithHoles(outer, holes, placement.Reflected, s);
            else if (outer.Length == 3)
                EmitOriented(s, outer[0], outer[1], outer[2], placement.Reflected);
            else {
                s.EnsurePolyCapacity(outer.Length);
                Array.Copy(outer, s.Poly, outer.Length);
                TriangulatePolygon(s, outer.Length, placement.Reflected);
            }
        }
    }

    private void TriangulatedFaceSet(long pos, Affine3 placement, Scratch s) {
        if (!this.PeekRef(pos, out var points) || !this.PointList(points, placement, s) || !this.Next(ref pos) || !this.Next(ref pos)
            || !this.Next(ref pos)) {
            s.Bad = true;
            return;
        }
        var triangles = pos;
        var remap = false;
        if (this.Next(ref pos)) {
            var inner = pos;
            if (this.Open(ref inner)) {
                this.Ws(ref inner);
                remap = inner < this._len && this._p[inner] != (byte)'(' && this.IndexList(pos, s);
            }
        }
        if (!this.Open(ref triangles)) { s.Bad = true; return; }
        while (triangles < this._len) {
            var c = this._p[triangles];
            if (c <= (byte)' ' || c == (byte)',') { triangles++; continue; }
            if (c != (byte)'(') break;
            triangles++;
            this.TriangulateIndexedFace(ref triangles, remap, placement.Reflected, s);
        }
    }

    private void FacetedBrep(long pos, Affine3 placement, Scratch s) {
        if (!this.PeekRef(pos, out var shellId)) { s.Bad = true; return; }
        this.ReadFaceShell(shellId, placement, s);
    }

    private void ShellBasedSurfaceModel(long pos, Affine3 placement, Scratch s) {
        // IfcShellBasedSurfaceModel(SbsmBoundary: SET OF IfcShell [IfcOpenShell | IfcClosedShell])
        if (!this.Open(ref pos)) { s.Bad = true; return; }
        while (this.NextRef(ref pos, out var shellId))
            this.ReadFaceShell(shellId, placement, s);
    }

    private void FaceBasedSurfaceModel(long pos, Affine3 placement, Scratch s) {
        // IfcFaceBasedSurfaceModel(FbsmFaces: SET OF IfcConnectedFaceSet)
        if (!this.Open(ref pos)) { s.Bad = true; return; }
        while (this.NextRef(ref pos, out var setId))
            this.ReadFaceShell(setId, placement, s);
    }

    private Vector3[]? ReadPolyLoopPoints(int loopId, Affine3 placement, Scratch s) {
        var loop = this.Find(loopId, Kind.PolyLoop);
        if (loop < 0 || !this.Open(ref loop)) { s.C.NonPolyLoopBounds++; s.HitUnsupported = true; return null; }
        var list = new List<Vector3>(8);
        while (this.NextRef(ref loop, out var pointId)) {
            if (!this.Coords(pointId, Kind.CartesianPoint, out var p)) { s.Bad = true; continue; }
            list.Add(this.ToLocalFeet(placement, p.X, p.Y, p.Z));
        }
        return list.Count >= 3 ? list.ToArray() : null;
    }

    private void ReadFaceShell(int shellId, Affine3 placement, Scratch s) {
        var shellKind = this.KindOf(shellId, out var pos);
        if (shellKind is not (Kind.ClosedShell or Kind.OpenShell or Kind.ConnectedFaceSet) || !this.Open(ref pos)) {
            s.Bad = true;
            return;
        }
        while (this.NextRef(ref pos, out var faceId)) {
            var face = this.Find(faceId, Kind.Face);
            if (face < 0 || !this.Open(ref face)) { s.Bad = true; continue; }
            long outer = -1, firstBound = -1;
            var boundPositions = new List<long>(4);
            while (this.NextRef(ref face, out var boundId)) {
                var kind = this.KindOf(boundId, out var bound);
                if (kind is not (Kind.FaceOuterBound or Kind.FaceBound)) { s.Bad = true; continue; }
                boundPositions.Add(bound);
                if (firstBound < 0) firstBound = bound;
                if (kind == Kind.FaceOuterBound && outer < 0) outer = bound;
            }
            if (outer < 0) outer = firstBound;
            if (outer < 0 || !this.PeekRef(outer, out var outerLoopId)) { s.Bad = true; continue; }

            if (boundPositions.Count == 1) {
                var loop = this.Find(outerLoopId, Kind.PolyLoop);
                if (loop < 0 || !this.Open(ref loop)) { s.C.NonPolyLoopBounds++; s.HitUnsupported = true; continue; }
                var n = 0;
                Vector3 v0 = default, v1 = default, v2 = default;
                while (this.NextRef(ref loop, out var pointId)) {
                    if (!this.Coords(pointId, Kind.CartesianPoint, out var p)) { s.Bad = true; continue; }
                    var v = this.ToLocalFeet(placement, p.X, p.Y, p.Z);
                    if (n == 0) v0 = v;
                    else if (n == 1) v1 = v;
                    else if (n == 2) v2 = v;
                    else {
                        if (n == 3) {
                            s.EnsurePolyCapacity(4);
                            s.Poly[0] = v0; s.Poly[1] = v1; s.Poly[2] = v2;
                        }
                        s.EnsurePolyCapacity(n + 1);
                        s.Poly[n] = v;
                    }
                    n++;
                }
                if (n < 3) { s.Bad = true; continue; }
                if (n == 3) { EmitOriented(s, v0, v1, v2, placement.Reflected); continue; }
                TriangulatePolygon(s, n, placement.Reflected);
                continue;
            }

            var outerPts = this.ReadPolyLoopPoints(outerLoopId, placement, s);
            if (outerPts is null) continue;
            var holes = new List<Vector3[]>(boundPositions.Count - 1);
            foreach (var bPos in boundPositions) {
                if (bPos == outer) continue;
                if (!this.PeekRef(bPos, out var holeLoopId)) { s.Bad = true; continue; }
                if (this.ReadPolyLoopPoints(holeLoopId, placement, s) is { } hPts) holes.Add(hPts);
            }
            if (holes.Count > 0)
                TriangulatePolygonWithHoles(outerPts, holes, placement.Reflected, s);
            else if (outerPts.Length == 3)
                EmitOriented(s, outerPts[0], outerPts[1], outerPts[2], placement.Reflected);
            else {
                s.EnsurePolyCapacity(outerPts.Length);
                Array.Copy(outerPts, s.Poly, outerPts.Length);
                TriangulatePolygon(s, outerPts.Length, placement.Reflected);
            }
        }
    }

    private static Aabb ComputeBounds(ReadOnlySpan<Vector3> vertices) {
        if (vertices.IsEmpty) return Aabb.Empty;
        Vector3 min = vertices[0], max = vertices[0];
        foreach (var v in vertices) {
            min = Vector3.Min(min, v);
            max = Vector3.Max(max, v);
        }
        return new Aabb(min.X, min.Y, min.Z, max.X, max.Y, max.Z);
    }

    private static bool IsFinite(double v) => !double.IsNaN(v) && !double.IsInfinity(v);

    private static int ClampInt(long value, int min, int max) =>
        value < min ? min : value > max ? max : (int)value;
}
