using System.Numerics;

namespace Pe.Space;

/// <summary>Point or displacement in the caller's frame, in feet.</summary>
public readonly record struct Vec3(double X, double Y, double Z) {
    public static readonly Vec3 UnitX = new(1, 0, 0);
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
    internal bool Packed { get; private init; }
    public static Triangle3 FromPacked(Vector3 a, Vector3 b, Vector3 c, int prim) =>
        new(Vec3.Of(a), Vec3.Of(b), Vec3.Of(c), prim) { Packed = true };

    internal Vec3 Centroid => this.Packed
        ? Vec3.Of((Pack(this.A) + Pack(this.B) + Pack(this.C)) / 3f)
        : (this.A + this.B + this.C) * (1.0 / 3);
    internal static Vector3 Pack(Vec3 v) => new((float)v.X, (float)v.Y, (float)v.Z);
}

/// <summary>Basis vectors are the columns of the source-to-destination transform.</summary>
public readonly record struct Frame3(Vec3 Origin, Vec3 X, Vec3 Y, Vec3 Z) {
    public bool Reflected => this.X.Cross(this.Y).Dot(this.Z) < 0;
    public Vec3 Point(Vec3 p) => this.Origin + this.Vector(p);
    public Vec3 Vector(Vec3 v) => this.X * v.X + this.Y * v.Y + this.Z * v.Z;

    public bool Orthonormal => Math.Abs(this.X.Length - 1) < 1e-6 && Math.Abs(this.Y.Length - 1) < 1e-6
        && Math.Abs(this.Z.Length - 1) < 1e-6 && Math.Abs(this.X.Dot(this.Y)) < 1e-6
        && Math.Abs(this.X.Dot(this.Z)) < 1e-6 && Math.Abs(this.Y.Dot(this.Z)) < 1e-6;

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

    public Triangle3 Place(Triangle3 face) {
        var (b, c) = this.Reflected ? (face.C, face.B) : (face.B, face.C);
        return new(this.Point(face.A), this.Point(b), this.Point(c), face.Prim);
    }
}
