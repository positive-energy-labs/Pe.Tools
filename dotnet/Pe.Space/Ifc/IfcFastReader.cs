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
    /// <summary>Faces with inner void loops read by their outer loop alone, so they over-cover the void (approximate).</summary>
    public required long FacesWithVoidsOuterOnly { get; init; }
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
        PointList3D, IndexedFace, IndexedFaceWithVoids, ClosedShell, Face, FaceOuterBound, FaceBound, PolyLoop,
        CartesianPoint, Direction, Axis2Placement3D, LocalPlacement, SiUnit, ConversionBasedUnit, MeasureWithUnit,
        UnitAssignment, Unsupported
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
        "IFCADVANCEDBREP", "IFCADVANCEDBREPWITHVOIDS", "IFCFACETEDBREPWITHVOIDS", "IFCFACEBASEDSURFACEMODEL",
        "IFCSHELLBASEDSURFACEMODEL", "IFCMAPPEDITEM", "IFCTRIANGULATEDIRREGULARNETWORK", "IFCBSPLINESURFACEWITHKNOTS",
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
        Add("IFCCARTESIANPOINTLIST3D", Kind.PointList3D);
        Add("IFCINDEXEDPOLYGONALFACE", Kind.IndexedFace);
        Add("IFCINDEXEDPOLYGONALFACEWITHVOIDS", Kind.IndexedFaceWithVoids);
        Add("IFCCLOSEDSHELL", Kind.ClosedShell);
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
        for (var i = 0; i < ProductClasses.Length; i++) Add(ProductClasses[i].Class, Kind.Product, i);
        for (var i = 0; i < UnsupportedNames.Length; i++) Add(UnsupportedNames[i], Kind.Unsupported, i);
        return kinds;
    }

    private readonly record struct ProductRec(int Id, long Args, int Class);

    private sealed class Counters {
        public long NoRepresentation, NonPhysical, NoTriangles, UnresolvedPlacement, Malformed, NonBodyReps,
            ConvexNgons, ConcaveNgons, FallbackFanNgons, FacesWithVoids, ClaimedShapes, UnrecognisedItems,
            NonPolyLoopBounds, DegenerateTriangles;

        public void Add(Counters o) {
            this.NoRepresentation += o.NoRepresentation; this.NonPhysical += o.NonPhysical; this.NoTriangles += o.NoTriangles;
            this.UnresolvedPlacement += o.UnresolvedPlacement; this.Malformed += o.Malformed; this.NonBodyReps += o.NonBodyReps;
            this.ConvexNgons += o.ConvexNgons; this.ConcaveNgons += o.ConcaveNgons; this.FallbackFanNgons += o.FallbackFanNgons;
            this.FacesWithVoids += o.FacesWithVoids; this.ClaimedShapes += o.ClaimedShapes;
            this.UnrecognisedItems += o.UnrecognisedItems; this.NonPolyLoopBounds += o.NonPolyLoopBounds;
            this.DegenerateTriangles += o.DegenerateTriangles;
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
            FacesWithVoidsOuterOnly = total.FacesWithVoids,
            IndexSeconds = indexSeconds,
            ResolveSeconds = clock.Elapsed.TotalSeconds - indexSeconds,
        };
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

        if (!this.Next(ref shape) || !this.Next(ref shape) || !this.Open(ref shape)) {
            s.C.Malformed++;
            skipped = new IfcSkippedElement(rec.Id, globalId, ifcClass, category, IfcSkipReason.Malformed);
            return null;
        }
        while (this.NextRef(ref shape, out var representationId)) {
            var rep = this.Find(representationId, Kind.ShapeRepresentation);
            if (rep < 0 || !this.Next(ref rep)) { s.C.UnrecognisedItems++; s.HitUnsupported = true; continue; }
            var identifier = this.PeekStringBytes(rep);
            if (!identifier.IsEmpty && !identifier.SequenceEqual("Body"u8) && !identifier.SequenceEqual("Facetation"u8)) {
                s.C.NonBodyReps++;
                continue;
            }
            if (!this.Next(ref rep) || !this.Next(ref rep) || !this.Open(ref rep)) { s.Bad = true; continue; }
            while (this.NextRef(ref rep, out var itemId)) {
                switch (this.KindOf(itemId, out var item)) {
                    case Kind.PolygonalFaceSet: this.PolygonalFaceSet(item, frame, s); break;
                    case Kind.TriangulatedFaceSet: this.TriangulatedFaceSet(item, frame, s); break;
                    case Kind.FacetedBrep: this.FacetedBrep(item, frame, s); break;
                    case Kind.Unsupported: s.HitUnsupported = true; break;
                    default: s.C.UnrecognisedItems++; s.HitUnsupported = true; break;
                }
            }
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

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private Vector3 ToLocalFeet(Frame3 placement, double x, double y, double z) {
        if (!placement.IsIdentity) {
            var p = placement.Point(new Vec3(x, y, z));
            x = p.X; y = p.Y; z = p.Z;
        }
        return new Vector3((float)(x * this._feet), (float)(y * this._feet), (float)(z * this._feet));
    }

    private bool PointList(int id, Frame3 placement, Scratch s) {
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

    private void TriangulateIndexedFace(ref long pos, bool remap, Scratch s) {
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
        if (n == 3) { s.Emit(v0, v1, v2); return; }
        TriangulatePolygon(s, n);
    }

    /// <summary>Triangulates an n-gon (<paramref name="n" /> &gt; 3) in <c>s.Poly[0..n]</c>.
    /// Exact fan for convex polygons, 2D projected ear-clipping for simple concave polygons, and explicit
    /// approximate fallback fan only when a polygon is non-simple/self-intersecting.</summary>
    private static void TriangulatePolygon(Scratch s, int n) {
        // Compute Newell normal of the polygon loop.
        var normal = Vector3.Zero;
        for (var i = 0; i < n; i++) {
            var curr = s.Poly[i];
            var next = s.Poly[(i + 1) % n];
            normal.X += (curr.Y - next.Y) * (curr.Z + next.Z);
            normal.Y += (curr.Z - next.Z) * (curr.X + next.X);
            normal.Z += (curr.X - next.X) * (curr.Y + next.Y);
        }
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
            for (var i = 1; i < n - 1; i++) s.Emit(first, s.Poly[i], s.Poly[i + 1]);
            s.C.ConvexNgons++;
            return;
        }

        // Project onto the dominant 2D plane orthogonal to Newell normal (preserving positive signed area).
        var ax = Math.Abs(normal.X);
        var ay = Math.Abs(normal.Y);
        var az = Math.Abs(normal.Z);
        if (az >= ax && az >= ay) {
            var flip = normal.Z < 0;
            for (var i = 0; i < n; i++) {
                s.PolyX[i] = flip ? -s.Poly[i].X : s.Poly[i].X;
                s.PolyY[i] = s.Poly[i].Y;
                s.PolyIdx[i] = i;
            }
        } else if (ax >= ay) {
            var flip = normal.X < 0;
            for (var i = 0; i < n; i++) {
                s.PolyX[i] = flip ? -s.Poly[i].Y : s.Poly[i].Y;
                s.PolyY[i] = s.Poly[i].Z;
                s.PolyIdx[i] = i;
            }
        } else {
            var flip = normal.Y < 0;
            for (var i = 0; i < n; i++) {
                s.PolyX[i] = flip ? -s.Poly[i].Z : s.Poly[i].Z;
                s.PolyY[i] = s.Poly[i].X;
                s.PolyIdx[i] = i;
            }
        }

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
                    if (PointInTri2D(px, py, ax2, ay2, bx2, by2, cx2, cy2)) {
                        containsOther = true;
                        break;
                    }
                }
                if (containsOther) continue;

                s.Emit(s.Poly[ia], s.Poly[ib], s.Poly[ic]);
                for (var k = i; k < rem - 1; k++) s.PolyIdx[k] = s.PolyIdx[k + 1];
                rem--;
                earFound = true;
                break;
            }
            if (!earFound) break;
        }

        if (rem == 3) {
            s.Emit(s.Poly[s.PolyIdx[0]], s.Poly[s.PolyIdx[1]], s.Poly[s.PolyIdx[2]]);
            s.C.ConcaveNgons++;
            return;
        }

        // Non-simple / self-intersecting fallback: revert partial ears, emit fan, and flag as approximate!
        s.OutCount = startOut;
        var anchor = s.Poly[0];
        for (var i = 1; i < n - 1; i++) s.Emit(anchor, s.Poly[i], s.Poly[i + 1]);
        s.C.FallbackFanNgons++;
        s.Approximated = true;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool PointInTri2D(float px, float py, float ax, float ay, float bx, float by, float cx, float cy) {
        var c1 = ((bx - ax) * (py - ay)) - ((by - ay) * (px - ax));
        var c2 = ((cx - bx) * (py - by)) - ((cy - by) * (px - bx));
        var c3 = ((ax - cx) * (py - cy)) - ((ay - cy) * (px - cx));
        return c1 >= -1e-9f && c2 >= -1e-9f && c3 >= -1e-9f;
    }

    private void PolygonalFaceSet(long pos, Frame3 placement, Scratch s) {
        if (!this.PeekRef(pos, out var points) || !this.PointList(points, placement, s) || !this.Next(ref pos) || !this.Next(ref pos)) {
            s.Bad = true;
            return;
        }
        var faces = pos;
        var remap = this.Next(ref pos) && this.IndexList(pos, s);
        if (!this.Open(ref faces)) { s.Bad = true; return; }
        while (this.NextRef(ref faces, out var faceId)) {
            var kind = this.KindOf(faceId, out var face);
            if (kind is not (Kind.IndexedFace or Kind.IndexedFaceWithVoids) || !this.Open(ref face)) { s.Bad = true; continue; }
            if (kind == Kind.IndexedFaceWithVoids) {
                s.C.FacesWithVoids++;
                s.Approximated = true;
            }
            this.TriangulateIndexedFace(ref face, remap, s);
        }
    }

    private void TriangulatedFaceSet(long pos, Frame3 placement, Scratch s) {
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
            this.TriangulateIndexedFace(ref triangles, remap, s);
        }
    }

    private void FacetedBrep(long pos, Frame3 placement, Scratch s) {
        if (!this.PeekRef(pos, out var shellId) || (pos = this.Find(shellId, Kind.ClosedShell)) < 0 || !this.Open(ref pos)) {
            s.Bad = true;
            return;
        }
        while (this.NextRef(ref pos, out var faceId)) {
            var face = this.Find(faceId, Kind.Face);
            if (face < 0 || !this.Open(ref face)) { s.Bad = true; continue; }
            long outer = -1, firstBound = -1;
            var bounds = 0;
            while (this.NextRef(ref face, out var boundId)) {
                var kind = this.KindOf(boundId, out var bound);
                if (kind is not (Kind.FaceOuterBound or Kind.FaceBound)) { s.Bad = true; continue; }
                bounds++;
                if (firstBound < 0) firstBound = bound;
                if (kind == Kind.FaceOuterBound && outer < 0) outer = bound;
            }
            if (outer < 0) outer = firstBound;
            if (outer < 0 || !this.PeekRef(outer, out var loopId)) { s.Bad = true; continue; }
            if (bounds > 1) {
                s.C.FacesWithVoids++;
                s.Approximated = true;
            }
            var loop = this.Find(loopId, Kind.PolyLoop);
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
            if (n == 3) { s.Emit(v0, v1, v2); continue; }
            TriangulatePolygon(s, n);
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
