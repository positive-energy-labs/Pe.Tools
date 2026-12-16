using System.Numerics;

namespace Pe.Space;

/// <summary>Point or displacement in the caller's frame, in feet.</summary>
public readonly record struct Vec3(double X, double Y, double Z) {
    public static readonly Vec3 UnitX = new(1, 0, 0);
    public static readonly Vec3 UnitY = new(0, 1, 0);
    public static readonly Vec3 UnitZ = new(0, 0, 1);
    public static Vec3 Of(Vector3 p) => new(p.X, p.Y, p.Z);
    public static Vec3 Of(IReadOnlyList<double> p) => new(p[0], p[1], p[2]);
    public static Vec3 operator +(Vec3 a, Vec3 b) => new(a.X + b.X, a.Y + b.Y, a.Z + b.Z);
    public static Vec3 operator -(Vec3 a, Vec3 b) => new(a.X - b.X, a.Y - b.Y, a.Z - b.Z);
    public static Vec3 operator *(Vec3 a, double n) => new(a.X * n, a.Y * n, a.Z * n);
    public double Dot(Vec3 b) => this.X * b.X + this.Y * b.Y + this.Z * b.Z;
    public Vec3 Cross(Vec3 b) => new(this.Y * b.Z - this.Z * b.Y, this.Z * b.X - this.X * b.Z, this.X * b.Y - this.Y * b.X);
    public double Length => Math.Sqrt(this.Dot(this));
    public Vec3 Normalized() => this * (1 / this.Length);
    public bool IsFinite => !double.IsNaN(this.X) && !double.IsInfinity(this.X)
        && !double.IsNaN(this.Y) && !double.IsInfinity(this.Y)
        && !double.IsNaN(this.Z) && !double.IsInfinity(this.Z);
    public override string ToString() => $"({this.X}, {this.Y}, {this.Z})";
    public double[] ToArray() => [this.X, this.Y, this.Z];
    internal static Vec3 Min(Vec3 a, Vec3 b) => new(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Min(a.Z, b.Z));
    internal static Vec3 Max(Vec3 a, Vec3 b) => new(Math.Max(a.X, b.X), Math.Max(a.Y, b.Y), Math.Max(a.Z, b.Z));
}

/// <summary>Widen packed vertices on demand so indexing never retains a second mesh.</summary>
public interface ITriangle {
    Triangle3 AsTriangle();
}

public readonly record struct Triangle3(Vec3 A, Vec3 B, Vec3 C, int Prim = 0) : ITriangle {
    Triangle3 ITriangle.AsTriangle() => this;

    // The captured mesh format fixes both the split order of the public tree and the
    // interpolation grid of its slice rings. Distance and ray predicates always use doubles.
    public bool Packed { get; internal init; }
    public static Triangle3 FromPacked(Vector3 a, Vector3 b, Vector3 c, int prim) =>
        new(Vec3.Of(a), Vec3.Of(b), Vec3.Of(c), prim) { Packed = true };

    internal Vec3 Centroid => this.Packed
        ? Vec3.Of((Pack(this.A) + Pack(this.B) + Pack(this.C)) / 3f)
        : (this.A + this.B + this.C) * (1.0 / 3);
    public static Vector3 Pack(Vec3 v) => new((float)v.X, (float)v.Y, (float)v.Z);
}

/// <summary>Precision policy when placing source-local geometry into host coordinates.</summary>
public enum PlacementPrecision {
    /// <summary>Transform in IEEE-754 double and keep double host vertices (retains <see cref="Triangle3.Packed" /> if input was float32).</summary>
    Double,
    /// <summary>Transform in IEEE-754 double, then quantize placed host vertices to float32.</summary>
    PackedFloat32
}

/// <summary>Result of placing source-local rows and triangles into host coordinates under one <see cref="Frame3" />.</summary>
public readonly record struct PlacedGeometry(PrimRow[] Rows, Triangle3[] Triangles);

/// <summary>Basis vectors are the columns of the source-to-destination transform.</summary>
public readonly record struct Frame3(Vec3 Origin, Vec3 X, Vec3 Y, Vec3 Z) {
    public static readonly Frame3 Identity = new(default, Vec3.UnitX, Vec3.UnitY, Vec3.UnitZ);

    public bool IsIdentity => this == Identity;
    public double Determinant => this.X.Cross(this.Y).Dot(this.Z);
    public bool Reflected => this.Determinant < 0;
    public Vec3 Point(Vec3 p) => this.Origin + this.Vector(p);
    public Vec3 Vector(Vec3 v) => this.X * v.X + this.Y * v.Y + this.Z * v.Z;

    /// <summary>Composes a child-to-parent frame into this parent-to-host frame: <c>this.Compose(child).Point(p) == this.Point(child.Point(p))</c>.</summary>
    public Frame3 Compose(Frame3 child) => new(
        this.Point(child.Origin),
        this.Vector(child.X),
        this.Vector(child.Y),
        this.Vector(child.Z));

    /// <summary>Encode as a 16-element column-major homogeneous affine matrix matching <see cref="SourceObservation.ToHost" />.</summary>
    public IReadOnlyList<double> ToMatrix() => [
        this.X.X, this.X.Y, this.X.Z, 0,
        this.Y.X, this.Y.Y, this.Y.Z, 0,
        this.Z.X, this.Z.Y, this.Z.Z, 0,
        this.Origin.X, this.Origin.Y, this.Origin.Z, 1
    ];

    public bool Orthonormal => Math.Abs(this.X.Length - 1) < 1e-6 && Math.Abs(this.Y.Length - 1) < 1e-6
        && Math.Abs(this.Z.Length - 1) < 1e-6 && Math.Abs(this.X.Dot(this.Y)) < 1e-6
        && Math.Abs(this.X.Dot(this.Z)) < 1e-6 && Math.Abs(this.Y.Dot(this.Z)) < 1e-6;

    /// <summary>True when the transform is a finite rigid motion (proper rotation or reflection with unit orthogonal axes).</summary>
    public bool IsRigid => this.Origin.IsFinite && this.X.IsFinite && this.Y.IsFinite && this.Z.IsFinite && this.Orthonormal;

    /// <summary>Decode a 16-element column-major homogeneous affine matrix (<see cref="SourceObservation.ToHost" />).</summary>
    public static bool TryFromMatrix(IReadOnlyList<double>? m, out Frame3 frame) {
        frame = default;
        if (m is not { Count: 16 }) return false;
        for (var i = 0; i < 16; i++)
            if (double.IsNaN(m[i]) || double.IsInfinity(m[i])) return false;
        if (m[3] != 0 || m[7] != 0 || m[11] != 0 || m[15] != 1) return false;
        frame = new Frame3(
            new(m[12], m[13], m[14]),
            new(m[0], m[1], m[2]),
            new(m[4], m[5], m[6]),
            new(m[8], m[9], m[10]));
        return true;
    }

    // A reflected box is symmetric about its centre. Flip Z to keep the scene frame right-handed.
    public SceneOrientedBox Box(Vec3 center, Vec3 half, SceneBoxFrame frame) =>
        new(center.ToArray(), this.X.ToArray(), this.Y.ToArray(), (this.Reflected ? this.Z * -1 : this.Z).ToArray(), half.ToArray(), frame);

    public Aabb Bounds(Vec3 min, Vec3 max) {
        var box = Aabb.Empty;
        foreach (var x in new[] { min.X, max.X })
        foreach (var y in new[] { min.Y, max.Y })
        foreach (var z in new[] { min.Z, max.Z })
            box = box.Include(this.Point(new Vec3(x, y, z)));
        return box;
    }

    /// <summary>Canonical triangle placement: transforms vertices into host coordinates and repairs winding
    /// on negative-determinant (reflected) placements so outward normals and solid-angle orientation stay consistent.</summary>
    public Triangle3 Place(Triangle3 face) => this.Place(face, face.Prim, PlacementPrecision.Double);

    /// <summary>Canonical triangle placement with explicit target primitive index and precision policy.
    /// Negative-determinant transforms swap vertices B and C to preserve outward winding.</summary>
    public Triangle3 Place(Triangle3 face, int prim, PlacementPrecision precision = PlacementPrecision.Double) {
        var (b, c) = this.Reflected ? (face.C, face.B) : (face.B, face.C);
        var pa = this.IsIdentity ? face.A : this.Point(face.A);
        var pb = this.IsIdentity ? b : this.Point(b);
        var pc = this.IsIdentity ? c : this.Point(c);
        return precision == PlacementPrecision.PackedFloat32
            ? Triangle3.FromPacked(Triangle3.Pack(pa), Triangle3.Pack(pb), Triangle3.Pack(pc), prim)
            : new Triangle3(pa, pb, pc, prim) { Packed = face.Packed };
    }

    /// <summary>Place source-local rows and their contiguous triangle runs into host coordinates once.
    /// Recomputes each row's <see cref="PrimRow.Box" /> strictly from its placed triangles, re-indexes
    /// <see cref="Triangle3.Prim" /> contiguously from <paramref name="primOffset" />, and repairs winding on reflection.</summary>
    public PlacedGeometry PlaceRows(
        IReadOnlyList<PrimRow> localRows,
        IReadOnlyList<Triangle3> localTriangles,
        int sourceIndex,
        PlacementPrecision precision = PlacementPrecision.Double,
        bool includeCurves = true,
        int primOffset = 0
    ) {
        if (localRows.Count == 0) {
            if (localTriangles.Count != 0)
                throw new ArgumentException("Local triangles provided without owning rows.", nameof(localTriangles));
            return new PlacedGeometry([], []);
        }

        var rows = new List<PrimRow>(localRows.Count);
        var triangles = new List<Triangle3>(localTriangles.Count);
        var offset = 0;
        for (var r = 0; r < localRows.Count; r++) {
            var row = localRows[r];
            if (row.Triangles < 0 || row.Triangles > localTriangles.Count - offset)
                throw new ArgumentException($"Row {r} triangle count ({row.Triangles}) exceeds local triangle buffer.", nameof(localRows));
            var keep = includeCurves || row.Kind != PrimKind.Curve2D;
            if (keep) {
                var prim = primOffset + rows.Count;
                var box = Aabb.Empty;
                for (var i = offset; i < offset + row.Triangles; i++) {
                    var placed = this.Place(localTriangles[i], prim, precision);
                    triangles.Add(placed);
                    box = box.Include(placed.A).Include(placed.B).Include(placed.C);
                }
                rows.Add(row with { Source = sourceIndex, Box = box });
            }
            offset += row.Triangles;
        }
        if (offset != localTriangles.Count)
            throw new ArgumentException("Local triangle buffer has unowned trailing triangles.", nameof(localTriangles));
        return new PlacedGeometry(rows.ToArray(), triangles.ToArray());
    }
}
