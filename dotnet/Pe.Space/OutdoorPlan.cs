namespace Pe.Space;

public enum PlanSide { Solid, Outdoors, Enclosed }

public sealed class OutdoorPlan {
    public const double CellFt = 0.25;
    private const double MinSpaceSqft = 8;
    private const double MinSpaceHalfWidthFt = 0.9;
    private static readonly double[] Gaps = [6, 9, 3, 0];

    private readonly double _x0, _y0;
    private readonly int _w, _h;
    private readonly bool[] _solid;
    private readonly int[] _owner;
    private readonly float[] _clear;
    private readonly bool[] _isSpace;
    private readonly Dictionary<double, bool[]> _outdoors = [];

    public OutdoorPlan(double minX, double minY, double maxX, double maxY, IEnumerable<(int Owner, IEnumerable<double[]> Rings)> walls) {
        (this._x0, this._y0) = (minX, minY);
        this._w = (int)((maxX - minX) / CellFt) + 1;
        this._h = (int)((maxY - minY) / CellFt) + 1;
        var drawn = new int[this._w * this._h];
        foreach (var (owner, rings) in walls)
            foreach (var ring in rings)
                for (var i = 0; i < ring.Length; i += 2)
                    this.Draw(drawn, owner + 1, ring[i], ring[i + 1], ring[(i + 2) % ring.Length], ring[(i + 3) % ring.Length]);
        this._owner = this.Thicken(drawn);
        this._solid = Array.ConvertAll(this._owner, o => o != 0);
        this._clear = this.DistanceTo(this._solid);
        this._isSpace = this.Spaces();
    }

    public PlanSide At(double x, double y, double gapFt = 6) {
        if (this.Cell(x, y) is not { } cell) return PlanSide.Outdoors;
        if (this._solid[cell]) return PlanSide.Solid;
        if (this.Outdoors(gapFt)[cell]) return PlanSide.Outdoors;
        return this._isSpace[cell] ? PlanSide.Enclosed : PlanSide.Solid;
    }

    public int? OwnerAt(double x, double y) =>
        this.Cell(x, y) is { } cell && this._owner[cell] > 0 ? this._owner[cell] - 1 : null;

    public (PlanSide Front, PlanSide Back) Sides(double x, double y, double nx, double ny, double halfDepthFt,
        bool roomInFront = false, bool roomBehind = false) {
        var sides = (Front: PlanSide.Solid, Back: PlanSide.Solid);
        foreach (var gap in Gaps) {
            sides = (roomInFront ? PlanSide.Enclosed : this.Look(x, y, nx, ny, halfDepthFt, gap),
                roomBehind ? PlanSide.Enclosed : this.Look(x, y, -nx, -ny, halfDepthFt, gap));
            if (sides.Front != PlanSide.Solid && sides.Back != PlanSide.Solid && sides is not (PlanSide.Outdoors, PlanSide.Outdoors)) break;
        }
        return sides;
    }

    private PlanSide Look(double x, double y, double nx, double ny, double halfDepthFt, double gapFt) =>
        Enumerable.Range(0, 14).Select(i => halfDepthFt + 0.6 + (i * CellFt))
            .Select(r => this.At(x + (nx * r), y + (ny * r), gapFt)).Where(side => side != PlanSide.Solid).Take(5)
            .GroupBy(side => side).OrderByDescending(side => side.Count()).Select(side => side.Key).FirstOrDefault();

    private int? Cell(double x, double y) {
        var (i, j) = ((int)Math.Floor((x - this._x0) / CellFt), (int)Math.Floor((y - this._y0) / CellFt));
        return i < 0 || j < 0 || i >= this._w || j >= this._h ? null : (j * this._w) + i;
    }

    private void Draw(int[] grid, int value, double ax, double ay, double bx, double by) {
        var steps = Math.Max(1, (int)(Math.Sqrt(((bx - ax) * (bx - ax)) + ((by - ay) * (by - ay))) / CellFt * 2) + 1);
        for (var k = 0; k <= steps; k++)
            if (this.Cell(ax + ((bx - ax) * k / steps), ay + ((by - ay) * k / steps)) is { } cell) grid[cell] = value;
    }

    private int[] Thicken(int[] drawn) {
        var grown = (int[])drawn.Clone();
        for (var cell = 0; cell < drawn.Length; cell++) {
            if (drawn[cell] == 0) continue;
            foreach (var near in this.Neighbours(cell)) if (grown[near] == 0) grown[near] = drawn[cell];
        }
        return grown;
    }

    private IEnumerable<int> Neighbours(int cell) {
        var i = cell % this._w;
        if (i > 0) yield return cell - 1;
        if (i < this._w - 1) yield return cell + 1;
        if (cell >= this._w) yield return cell - this._w;
        if (cell < (this._w * this._h) - this._w) yield return cell + this._w;
    }

    private bool[] Outdoors(double gapFt) {
        if (this._outdoors.TryGetValue(gapFt, out var known)) return known;
        bool Open(int cell) => !this._solid[cell] && this._clear[cell] >= gapFt / 2;
        var reached = new bool[this._solid.Length];
        var next = new Stack<int>();
        void Reach(int cell) { if (!reached[cell] && Open(cell)) { reached[cell] = true; next.Push(cell); } }
        for (var i = 0; i < this._w; i++) { Reach(i); Reach(((this._h - 1) * this._w) + i); }
        for (var j = 0; j < this._h; j++) { Reach(j * this._w); Reach((j * this._w) + this._w - 1); }
        while (next.Count > 0) foreach (var near in this.Neighbours(next.Pop())) Reach(near);
        if (gapFt > 0) {
            var away = this.DistanceTo(reached);
            for (var cell = 0; cell < reached.Length; cell++) reached[cell] = !this._solid[cell] && away[cell] <= (gapFt / 2) + CellFt;
        }
        return this._outdoors[gapFt] = reached;
    }

    private bool[] Spaces() {
        var result = new bool[this._solid.Length];
        var seen = (bool[])this._solid.Clone();
        for (var start = 0; start < seen.Length; start++) {
            if (seen[start]) continue;
            var members = new List<int> { start };
            seen[start] = true;
            for (var k = 0; k < members.Count; k++)
                foreach (var near in this.Neighbours(members[k])) if (!seen[near]) { seen[near] = true; members.Add(near); }
            if (members.Count * CellFt * CellFt < MinSpaceSqft || members.Max(cell => this._clear[cell]) < MinSpaceHalfWidthFt) continue;
            foreach (var cell in members) result[cell] = true;
        }
        return result;
    }

    private float[] DistanceTo(bool[] marks) {
        const double far = 1e12;
        var squared = Array.ConvertAll(marks, mark => mark ? 0 : far);
        for (var i = 0; i < this._w; i++) LowerEnvelope(squared, i, this._w, this._h);
        for (var j = 0; j < this._h; j++) LowerEnvelope(squared, j * this._w, 1, this._w);
        return Array.ConvertAll(squared, d => (float)(Math.Sqrt(d) * CellFt));
    }

    private static void LowerEnvelope(double[] grid, int start, int stride, int count) {
        var f = new double[count];
        for (var q = 0; q < count; q++) f[q] = grid[start + (q * stride)];
        var roots = new int[count];
        var from = new double[count + 1];
        var k = 0;
        (from[0], from[1]) = (double.NegativeInfinity, double.PositiveInfinity);
        for (var q = 1; q < count; q++) {
            double Cross(int p) => (f[q] + ((double)q * q) - f[p] - ((double)p * p)) / (2.0 * (q - p));
            while (k > 0 && Cross(roots[k]) <= from[k]) k--;
            from[k + 1] = Cross(roots[k]);
            roots[++k] = q;
            from[k + 1] = double.PositiveInfinity;
        }
        k = 0;
        for (var q = 0; q < count; q++) {
            while (from[k + 1] < q) k++;
            grid[start + (q * stride)] = ((double)(q - roots[k]) * (q - roots[k])) + f[roots[k]];
        }
    }
}
