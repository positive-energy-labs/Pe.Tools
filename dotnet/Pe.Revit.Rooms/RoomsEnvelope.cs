using System.Text.RegularExpressions;
using Geometry = NetTopologySuite.Geometries.Geometry;
using GeometryFactory = NetTopologySuite.Geometries.GeometryFactory;
using NetTopologySuite.Operation.Union;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Rooms;

public static class RoomsEnvelope
{
    private const double LookUpFromFt = 5, LookDownFromFt = 1, ReachFt = 60, CutFt = 4, GlassTransparency = 30, SmallestRegionSqft = 10, FrameFt = 0.4, StoreyFt = 6;
    private static readonly BuiltInCategory? Toposolid = Enum.TryParse<BuiltInCategory>("OST_Toposolid", out var found) ? found : null;
    private static readonly HashSet<BuiltInCategory> Walls = [BuiltInCategory.OST_Walls];
    private static readonly HashSet<BuiltInCategory> Holes = [BuiltInCategory.OST_Windows, BuiltInCategory.OST_Doors, BuiltInCategory.OST_CurtainWallPanels];
    private static readonly HashSet<BuiltInCategory> Slabs =
        [BuiltInCategory.OST_Roofs, BuiltInCategory.OST_RoofSoffit, BuiltInCategory.OST_Floors, BuiltInCategory.OST_Ceilings];
    private static readonly HashSet<BuiltInCategory> Grounds =
        [BuiltInCategory.OST_Topography, .. Toposolid is { } solid ? new[] { solid } : []];
    private static readonly HashSet<BuiltInCategory> Overhead = [.. Slabs, BuiltInCategory.OST_Windows, BuiltInCategory.OST_CurtainWallPanels];
    private static readonly HashSet<BuiltInCategory> Underfoot = [.. Slabs, .. Grounds, BuiltInCategory.OST_StructuralFoundation];
    private static readonly HashSet<BuiltInCategory> Shell = [.. Slabs, BuiltInCategory.OST_StructuralFoundation];
    private static readonly Regex Glass = new("glass|glaz", RegexOptions.IgnoreCase);
    private static readonly Regex Rating = new(@"^\W*(?<u>u[\s_-]*(value|factor)?|thermal\s*transmittance)\W*$|^\W*(?<s>shgc|solar\s*heat\s*gain(\s*coefficient)?)\W*$", RegexOptions.IgnoreCase);

    private sealed record Piece(int Index, int Source, Element Element, BuiltInCategory Category, Aabb Box, Triangle3[] Triangles)
    {
        public List<double[]> Points { get; } = Triangles.SelectMany(t => new[] { t.A, t.B, t.C }).Select(p => new[] { p.X, p.Y, p.Z }).ToList();
        public IReadOnlyList<Element> Parts { get; init; } = [Element];
    }

    private sealed record Region(string Id, ViewPlan View, double FloorZ, string Name, double Sqft, List<List<double[]>> Loops)
    {
        private readonly (double X0, double Y0, double X1, double Y1) _box = (Loops.Min(l => l.Min(p => p[0])), Loops.Min(l => l.Min(p => p[1])),
            Loops.Max(l => l.Max(p => p[0])), Loops.Max(l => l.Max(p => p[1])));
        public Aabb Box => new(this._box.X0, this._box.Y0, this.FloorZ, this._box.X1, this._box.Y1, this.FloorZ);
        public bool Contains(double x, double y) => x >= this._box.X0 && x <= this._box.X1 && y >= this._box.Y0 && y <= this._box.Y1
            && ZoneScope.ContainsEvenOdd(this.Loops, x, y);
    }

    private sealed record Hole(IReadOnlyList<Piece> Pieces, double[] Normal, double Tilt, string DirectionFrom, Piece? Wall, FlatShape Shape,
        double Width, double Height, double Area, string SizeFrom, double HalfDepth)
    {
        public IReadOnlyList<Hole> Doors { get; init; } = [];
        public Piece First => this.Pieces[0];
        public double MidZ => (this.Shape.Z0 + this.Shape.Z1) / 2;
        public double[] At(double along, double outward) {
            var u = ((this.Shape.U0 + this.Shape.U1) / 2) + (along * this.Width);
            var n = this.Shape.N + outward;
            return [(this.Normal[0] * n) - (this.Normal[1] * u), (this.Normal[1] * n) + (this.Normal[0] * u)];
        }
    }

    public static RoomsEnvelopeData Read(Document doc, RoomsEnvelopeRequest request)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        if (request.Views is not { Count: > 0 }) throw new InvalidOperationException("Name at least one plan view by its UniqueId.");
        var views = request.Views.Distinct().Select(id => TakeoffAtlas.PlanView(doc, id)).Select(view => view.GenLevel is null
            ? throw new InvalidOperationException($"View '{view.Name}' has no level.") : ReadRegions(doc, view)).ToList();
        var regions = views.SelectMany(v => v.Regions).ToList();
        if (regions.Count == 0)
            return new([], views.Select(v => v.View).ToList(), [], [], [], new([], 0, 0, 0, [], [], [], [], [], 0, 0, 0, 0, clock.Elapsed.TotalMilliseconds));
        var world = SpaceWorld.PrepareBuilding(doc, regions.Select(r => r.Box).Aggregate((a, b) => a.Union(b)),
            [.. Walls, .. Holes, BuiltInCategory.OST_CurtainWallMullions, .. Underfoot]);
        return new Reader(world, regions).Read(views.Select(v => v.View).ToList(), clock);
    }

    private static (EnvelopeView View, List<Region> Regions) ReadRegions(Document doc, ViewPlan view)
    {
        var problems = new List<string>();
        var floorZ = view.GenLevel.ProjectElevation;
        var stored = RoomsRegionRecord.Read(doc);
        if (stored.Refusal is { } refusal) problems.Add($"The Rooms record could not be read: {refusal}");
        var drawn = new FilteredElementCollector(doc, view.Id).OfClass(typeof(FilledRegion)).Cast<FilledRegion>()
            .Select(fr => (Region: fr, Row: stored.Value?[fr.UniqueId], Loops: TakeoffAtlas.Boundaries(fr))).Where(r => r.Loops.Count > 0).ToList();
        Region Of(string id, string name, List<List<double[]>> loops) => new(id, view, floorZ, name, new ZoneScope { Loops = loops }.ExactGeometry().Area, loops);
        (EnvelopeView, List<Region>) Answer(EnvelopeRegionSource source, List<Region> regions)
        {
            var middles = regions.Select(r => (Region: r, Point: new ZoneScope { Loops = r.Loops }.ExactGeometry().InteriorPoint.Coordinate)).ToList();
            problems.AddRange(from outer in regions from inner in middles where inner.Region != outer && outer.Contains(inner.Point.X, inner.Point.Y)
                              select $"'{outer.Name}' ({outer.Id}) covers '{inner.Region.Name}' ({inner.Region.Id}), so faces and openings there may be on the wrong one.");
            return (new(view.UniqueId, view.Name, floorZ, source, problems), regions);
        }

        var rooms = drawn.Where(r => r.Row?.Role == TakeoffRecords.RoleRoomRegion)
            .Select(r => Of(r.Region.UniqueId, r.Row!.Fields.Name ?? "", r.Loops)).ToList();
        if (rooms.Count > 0) return Answer(EnvelopeRegionSource.RoomRegions, rooms);

        var loose = drawn.Where(r => r.Row is null).Select(r => Of(r.Region.UniqueId,
            r.Region.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() ?? "", r.Loops)).Where(r => r.Sqft >= SmallestRegionSqft).ToList();
        var inner = loose.ToDictionary(r => r, r => new ZoneScope { Loops = r.Loops }.ExactGeometry().InteriorPoint.Coordinate);
        var zones = loose.Where(zone => loose.Count(r => r.Sqft < zone.Sqft && zone.Contains(inner[r].X, inner[r].Y)) > 1).ToHashSet();
        if (loose.Count > zones.Count) return Answer(EnvelopeRegionSource.DrawnRegions, loose.Where(r => !zones.Contains(r)).ToList());

        try
        {
            var (found, dropped) = Pe.Revit.Partition.PartitionVerbs.ArchitectRooms(doc, view);
            problems.AddRange(dropped);
            var proposed = found.Select(room => Of(room.SourceKey, $"{room.Number} {room.Name}".Trim(),
                room.Loops.Select(loop => Enumerable.Range(0, loop.Length / 2).Select(i => new[] { loop[2 * i], loop[(2 * i) + 1] }).ToList()).ToList())).ToList();
            return Answer(proposed.Count > 0 ? EnvelopeRegionSource.ArchitectRooms : EnvelopeRegionSource.None, proposed);
        }
        catch (Pe.Revit.Partition.PartitionException ex)
        {
            problems.Add(ex.Message);
            return Answer(EnvelopeRegionSource.None, []);
        }
    }

    private sealed class Reader
    {
        private readonly World _world;
        private readonly List<Region> _regions;
        private readonly List<Piece> _pieces = [];
        private readonly Dictionary<(int, ElementId), Piece> _byElement = [];
        private readonly List<EnvelopeFrame> _frames;
        private readonly Dictionary<string, (int Source, ElementType Type)> _types = [];
        private readonly Dictionary<(double Z, bool Slabs), OutdoorPlan> _plans = [];
        private readonly Bvh<Triangle3> _cover;
        private readonly Aabb _extent;
        private readonly int _skipped;
        private readonly (int Elements, int Triangles) _size;
        private readonly List<WorldFound> _found;
        private readonly List<Piece> _plain = [];
        private readonly List<Hole> _holes;
        private readonly Dictionary<Region, double> _usualCeiling = [];

        internal Reader(World world, List<Region> regions)
        {
            (this._world, this._regions) = (world, regions);
            foreach (var parts in world.Elements().GroupBy(e => (e.Source, e.Element.Id)))
            {
                var element = parts.First().Element;
                if (LeftOut(element)) { this._skipped++; continue; }
                var index = this._pieces.Count;
                var piece = new Piece(index, parts.Key.Source, element, element.Category?.BuiltInCategory ?? BuiltInCategory.INVALID,
                    parts.Select(p => p.Box).Aggregate((a, b) => a.Union(b)),
                    parts.SelectMany(p => p.Triangles).Select(t => ((ITriangle)t).AsTriangle() with { Prim = index }).ToArray());
                this._pieces.Add(piece);
                this._byElement[(piece.Source, element.Id)] = piece;
            }
            this._size = (this._pieces.Count, this._pieces.Sum(p => p.Triangles.Length));
            this._found = world.Found(Holes).ToList();
            this._extent = this._pieces.Where(p => Walls.Contains(p.Category)).Select(p => p.Box).Concat(regions.Select(r => r.Box)).Aggregate((a, b) => a.Union(b)).Expand(12);
            this._cover = Bvh<Triangle3>.Build(this._pieces.Where(p => Overhead.Contains(p.Category) || Underfoot.Contains(p.Category)).SelectMany(p => p.Triangles).ToArray());
            var wallFeet = this._pieces.Where(p => Walls.Contains(p.Category)).GroupBy(p => p.Source)
                .ToDictionary(g => g.Key, g => g.Sum(p => Math.Max(p.Box.MaxX - p.Box.MinX, p.Box.MaxY - p.Box.MinY)));
            this._frames = world.Sources.Where(s => wallFeet.ContainsKey(s.Index)).Select(s => FrameOf(s, Math.Round(wallFeet[s.Index]))).ToList();
            this._holes = this.FindHoles();
        }

        internal RoomsEnvelopeData Read(IReadOnlyList<EnvelopeView> views, System.Diagnostics.Stopwatch clock)
        {
            var read = this._regions.Select(this.ReadRegion).ToList();
            foreach (var (region, i) in this._regions.Select((region, i) => (region, i))) this._usualCeiling[region] = read[i].Ceiling?.AverageFt ?? 10;
            this._plans.Clear();
            var (between, elsewhere) = (new List<Hole>(), new List<(Hole Hole, string Reason)>());
            var placed = new List<(Hole Hole, EnvelopeOpening Opening)>();
            foreach (var height in this._holes.GroupBy(h => CutOf(h.MidZ)))
            {
                foreach (var hole in height)
                    if (this.ReadHole(hole, read, between, elsewhere) is { } opening) placed.Add((hole, opening));
                this._plans.Clear();
            }
            var claims = placed.Select(p => new Claim(this.GlassSqft(p.Hole.First) is not null, p.Hole.Area,
                p.Hole.Doors.Select(d => placed.FindIndex(o => ReferenceEquals(o.Hole, d))).ToList())).ToList();
            var repeats = Envelope.Repeats(claims, (i, j) => SamePlace(placed[i].Hole, placed[j].Hole));
            var openings = placed.Where((_, i) => !repeats.ContainsKey(i)).Select(p => p.Opening).ToList();
            var coverage = this.CoverageOf(openings, between, elsewhere, repeats.Select(r => (placed[r.Key].Hole, placed[r.Value].Opening.Id)).ToList(), clock);
            return new(this._frames, views, read, openings, this._types.Select(pair => TypeOf(pair.Key, pair.Value.Source, pair.Value.Type)).ToList(), coverage);
        }

        private EnvelopeCoverage CoverageOf(IReadOnlyList<EnvelopeOpening> openings, List<Hole> between,
            List<(Hole Hole, string Reason)> elsewhere, List<(Hole Hole, string Of)> repeated, System.Diagnostics.Stopwatch clock)
        {
            static string Key(int source, string id) => $"{source}:{id}";
            var elements = this._found.ToDictionary(f => Key(f.Source, f.Element.UniqueId));
            List<WorldFound> Members(IEnumerable<Piece> pieces) => pieces.SelectMany(p => p.Parts.Select(e => Key(p.Source, e.UniqueId))).Where(elements.ContainsKey).Select(key => elements[key]).ToList();
            var plain = Members(this._plain);
            var inBetween = Members(between.SelectMany(h => h.Pieces)).Select(f => new EnvelopeElement(f.Source, f.Element.UniqueId, f.Element.Id.Value(), NameOf(f.Element))).ToList();
            var inElsewhere = elsewhere.SelectMany(e => Members(e.Hole.Pieces).Select(f => new EnvelopeLeftOut(f.Source, f.Element.UniqueId, f.Element.Id.Value(), NameOf(f.Element), e.Reason))).ToList();
            var again = repeated.SelectMany(r => Members(r.Hole.Pieces).Select(f => new EnvelopeRepeat(f.Source, f.Element.UniqueId, f.Element.Id.Value(), NameOf(f.Element), r.Of))).ToList();
            var listed = Members(this._holes.SelectMany(h => h.Pieces)).Concat(plain).Select(f => Key(f.Source, f.Element.UniqueId)).ToHashSet();
            var unread = new List<EnvelopeLeftOut>();
            foreach (var found in this._found.Where(f => !listed.Contains(Key(f.Source, f.Element.UniqueId))))
                if (WhyUnread(found) is { } reason) unread.Add(new(found.Source, found.Element.UniqueId, found.Element.Id.Value(), NameOf(found.Element), reason));
            var total = Envelope.EachInOnePlace(elements.Keys.ToList(), [
                ("openings", openings.SelectMany(o => o.Elements.Select(id => Key(o.Source, id)))),
                ("repeated openings", again.Select(e => Key(e.Source, e.Id))),
                ("openings between regions", inBetween.Select(e => Key(e.Source, e.Id))),
                ("openings elsewhere", inElsewhere.Select(e => Key(e.Source, e.Id))),
                ("openings not read", unread.Select(e => Key(e.Source, e.Id))),
                ("panels without glass", plain.Select(f => Key(f.Source, f.Element.UniqueId)))]);
            return new(this._world.UnreadLinks, this._world.UnreadElements, this._skipped, total, again, inBetween, inElsewhere, unread,
                plain.GroupBy(f => NameOf(f.Element)).OrderByDescending(g => g.Count()).Select(g => new EnvelopePanels(g.Key, g.Count())).ToList(),
                Math.Round(this._extent.MaxX - this._extent.MinX), Math.Round(this._extent.MaxY - this._extent.MinY),
                this._size.Elements, this._size.Triangles, Math.Round(clock.Elapsed.TotalMilliseconds));
        }

        private static bool LeftOut(Element element) => element.DemolishedPhaseId != ElementId.InvalidElementId || element.DesignOption is { IsPrimary: false };

        private static string? WhyUnread(WorldFound found) =>
            LeftOut(found.Element) ? "It is demolished, or in a design option that is not the main one."
            : found.Outcome == AcquisitionOutcome.Failed ? "Revit could not give its geometry."
            : found.Element.ViewSpecific ? "It belongs to one view, not to the building."
            : found.Outcome is null && found.Box is null ? "Revit gives it no position or extent."
            : found.Outcome == AcquisitionOutcome.Empty ? "It has no solid or mesh, and neither do its nested parts." : null;

        private EnvelopeRegion ReadRegion(Region region)
        {
            var plan = this.PlanAt(CutOf(region.FloorZ + CutFt));
            var others = this._regions.Where(r => r != region && r.View.Id == region.View.Id).ToList();
            int? Other(double x, double y) => others.FindIndex(r => r.Contains(x, y)) is var i and >= 0 ? i : null;
            var runs = region.Loops.SelectMany(loop => Envelope.Faces(loop, region.Contains, Other, plan)).ToList();
            var sources = runs.SelectMany(r => r.OwnerFt).GroupBy(o => this._pieces[o.Key].Source).OrderByDescending(g => g.Sum(o => o.Value)).ToList();
            var frame = this._frames.FirstOrDefault(f => sources.Count > 0 && f.Source == sources[0].Key);
            var faces = runs.Select((run, i) => new EnvelopeFace($"{region.Id}/{i}", run.A, run.B, Math.Round(run.LengthFt, 2),
                frame is null ? null : Math.Round(Envelope.Azimuth(run.NormalX, run.NormalY, frame.PlanUpAzimuthDegrees), 1),
                run.Beyond, run.Region is { } other ? others[other].Id : null, run.Beyond is Beyond.Outdoors or Beyond.Unresolved ? this.GroundBeside(run, region.FloorZ) : null,
                run.OwnerFt.GroupBy(o => this.UseType(this.WallBehind(this._pieces[o.Key])))
                    .Select(g => new EnvelopeRun(g.Key, Math.Round(g.Sum(o => o.Value), 2))).ToList())).ToList();

            var points = SamplePoints(region);
            var up = points.Select(p => this.Look(region, p, 1)).ToList();
            var down = points.Select(p => this.Look(region, p, -1)).ToList();
            var heights = up.Where(u => u.SurfaceZ is not null).Select(u => u.SurfaceZ!.Value - region.FloorZ).ToList();
            return new(region.Id, region.View.UniqueId, region.Name, Math.Round(region.Sqft, 1), region.Loops, frame?.Source,
                heights.Count == 0 ? null : new(Math.Round(heights.Min(), 2), Math.Round(heights.Average(), 2), Math.Round(heights.Max(), 2), Math.Round((double)heights.Count / points.Count, 3)),
                Shares(up), Shares(down), faces);
        }

        private static IReadOnlyList<EnvelopeCover> Shares(List<(Beyond Beyond, string? Region, double? SurfaceZ, double? GapFt, IReadOnlyList<string> Types)> looks) =>
            looks.GroupBy(l => (l.Beyond, l.Region)).OrderByDescending(g => g.Count()).Select(g => new EnvelopeCover(g.Key.Beyond, g.Key.Region,
                Math.Round((double)g.Count() / looks.Count, 3), g.Any(l => l.GapFt is not null) ? Math.Round(g.Where(l => l.GapFt is not null).Average(l => l.GapFt!.Value), 2) : null,
                g.SelectMany(l => l.Types).GroupBy(t => t).OrderByDescending(t => t.Count()).Select(t => t.Key).ToList())).ToList();

        private static List<double[]> SamplePoints(Region region)
        {
            var step = Math.Max(1, Math.Sqrt(region.Sqft / 120));
            var points = new List<double[]>();
            for (var x = region.Box.MinX + (step / 2); x < region.Box.MaxX; x += step)
                for (var y = region.Box.MinY + (step / 2); y < region.Box.MaxY; y += step)
                    if (region.Contains(x, y)) points.Add([x, y]);
            if (points.Count > 0) return points;
            var inside = new ZoneScope { Loops = region.Loops }.ExactGeometry().InteriorPoint;
            return [[inside.X, inside.Y]];
        }

        private (Beyond Beyond, string? Region, double? SurfaceZ, double? GapFt, IReadOnlyList<string> Types) Look(Region region, double[] p, int sign)
        {
            var wanted = sign > 0 ? Overhead : Underfoot;
            var from = region.FloorZ + (sign > 0 ? LookUpFromFt : LookDownFromFt);
            var layers = Envelope.Layers(this._cover.Column(p[0], p[1], from, sign, ReachFt, i => wanted.Contains(this._pieces[i].Category)));
            if (sign < 0 && layers.Count > 0 && layers[0].FromZ < region.FloorZ - 1.5) layers = [];
            var types = layers.Count == 0 ? [] : layers[0].Owners.Select(o => this._pieces[o]).Where(o => !Grounds.Contains(o.Category)).Select(this.UseType).ToList();
            double? surface = layers.Count == 0 ? null : layers[0].FromZ;
            double? gap = layers.Count > 1 ? Math.Abs(layers[1].FromZ - layers[0].ToZ) : null;
            var beyond = this._regions.Where(r => sign > 0 ? r.FloorZ > region.FloorZ + 6 : r.FloorZ < region.FloorZ - 6)
                .Where(r => r.Contains(p[0], p[1])).OrderBy(r => Math.Abs(r.FloorZ - region.FloorZ)).FirstOrDefault();
            if (beyond is not null && (sign > 0 ? layers.Count < 2 || Math.Abs(layers[0].ToZ - beyond.FloorZ) < 4 : Envelope.StandsOver(layers, beyond.FloorZ, StoreyFt)))
                return (Beyond.Region, beyond.Id, surface, null, types);
            if (layers.Count == 0) return (Beyond.Unresolved, null, null, null, types);
            if (sign > 0 && gap is null) return (Beyond.Outdoors, null, surface, null, types);
            if (sign > 0 && gap < StoreyFt) return (Beyond.Enclosed, null, surface, gap, types);
            bool Earth(CoverLayer layer) => layer.Owners.Any(o => Grounds.Contains(this._pieces[o].Category));
            if (sign < 0 && (Earth(layers[0]) || (gap < 2 && Earth(layers[1])))) return (Beyond.Ground, null, surface, gap, types);
            if (gap is null) return (Beyond.Unresolved, null, surface, null, types);
            var side = this.PlanAt(CutOf((layers[0].ToZ + layers[1].FromZ) / 2), slabs: true).At(p[0], p[1]);
            return (side == PlanSide.Enclosed ? Beyond.Enclosed : sign < 0 && side == PlanSide.Outdoors && gap >= StoreyFt ? Beyond.Outdoors : Beyond.Unresolved, null, surface, gap, types);
        }

        private double? GroundBeside(FaceRun run, double floorZ)
        {
            var (x, y) = (((run.A[0] + run.B[0]) / 2) + (run.NormalX * 3), ((run.A[1] + run.B[1]) / 2) + (run.NormalY * 3));
            var hits = this._cover.Column(x, y, floorZ + 40, -1, 80, i => Grounds.Contains(this._pieces[i].Category));
            return hits.Count == 0 ? null : Math.Round(hits[0].Z - floorZ, 2);
        }

        private List<Hole> FindHoles()
        {
            var holes = new List<Hole>();
            var panels = new List<(Piece Piece, double[] Normal, Piece? Wall, string From, FlatShape Shape)>();
            var members = this._found.Where(f => !LeftOut(f.Element)).ToLookup(f => (f.Source, Outermost(f.Element)!.Id), f => f.Element);
            foreach (var family in this._pieces.Select(p => (Piece: p, Root: Outermost(p.Element))).Where(p => p.Root is not null).GroupBy(p => (p.Piece.Source, p.Root!.Id), p => p.Piece).ToList())
            {
                var parts = family.ToList();
                var root = Outermost(parts[0].Element)!;
                var piece = new Piece(this._pieces.Count, parts[0].Source, root, root.Category.BuiltInCategory, parts.Select(p => p.Box).Aggregate((a, b) => a.Union(b)),
                    parts.SelectMany(p => p.Triangles).ToArray()) { Parts = parts.Select(p => p.Element).Concat(members[family.Key]).GroupBy(e => e.Id).Select(g => g.First()).ToList() };
                this._pieces.Add(piece);
                var (plane, area) = Envelope.FacingUp(piece.Triangles);
                var panel = piece.Category == BuiltInCategory.OST_CurtainWallPanels;
                if (panel && this.GlassSqft(piece) is null && !Glass.IsMatch(NameOf(piece.Element))) { this._plain.Add(piece); continue; }
                var overhead = piece.Element is FamilyInstance { Host: RoofBase } || (panel && plane[2] > 0.3);
                if (overhead)
                {
                    var flat = Math.Sqrt((plane[0] * plane[0]) + (plane[1] * plane[1]));
                    double[] facing = flat > 0.05 ? [plane[0] / flat, plane[1] / flat] : Envelope.ThinDirection(piece.Points);
                    var shape = Envelope.Flatten(piece.Points, facing);
                    var (w, h, from) = panel ? (null, null, "shape") : SizeOf(piece, shape.WidthFt, shape.DepthFt / Math.Max(plane[2], 0.3));
                    var width = w ?? shape.WidthFt;
                    holes.Add(new([piece], facing, Math.Acos(Math.Min(1, plane[2])) * 180 / Math.PI, "glass-plane", null, shape, width, h ?? (area / width),
                        w * h ?? area, from, shape.DepthFt / 2));
                    continue;
                }
                var (normal, wall, directionFrom) = this.Facing(piece);
                var outline = Envelope.Flatten(piece.Points, normal);
                if (panel) { panels.Add((piece, normal, wall, directionFrom, outline)); continue; }
                if (directionFrom == "wall-beside" && outline.WidthFt < outline.DepthFt)
                {
                    (normal, wall, directionFrom) = (Envelope.ThinDirection(piece.Points), null, "own-shape");
                    outline = Envelope.Flatten(piece.Points, normal);
                }
                var (typeWidth, typeHeight, sizeFrom) = SizeOf(piece, outline.WidthFt, outline.HeightFt);
                var (wide, high) = (typeWidth ?? outline.WidthFt, typeHeight ?? outline.HeightFt);
                if (wall is not null) outline = outline with { N = this.MidPlane(wall, outline, normal) };
                holes.Add(new([piece], normal, 90, directionFrom, wall, outline, wide, high, sizeFrom == "type" ? wide * high : outline.AreaSqft, sizeFrom, HalfDepth(wall, outline)));
            }
            var mullions = this._pieces.Where(p => p.Category == BuiltInCategory.OST_CurtainWallMullions && p.Triangles.Length > 0).ToList();
            var doors = holes.Where(h => h.First.Category == BuiltInCategory.OST_Doors).ToList();
            foreach (var unit in Envelope.Units(panels.Select(p => ($"{p.Piece.Source}", p.Normal, p.Shape)).ToList()))
            {
                var parts = unit.Select(i => panels[i]).ToList();
                var normal = parts[0].Normal;
                var panes = Envelope.Flatten(parts.SelectMany(p => p.Piece.Points).ToList(), normal);
                var around = parts.Select(p => p.Piece.Box).Aggregate((a, b) => a.Union(b)).Expand(FrameFt);
                var (wide, high) = (Box(panes with { U0 = panes.U0 - FrameFt, U1 = panes.U1 + FrameFt }), Box(panes with { Z0 = panes.Z0 - FrameFt, Z1 = panes.Z1 + FrameFt }));
                var frame = mullions.Where(m => m.Source == parts[0].Piece.Source && m.Box.Overlaps(around)).Select(m => Envelope.Flatten(m.Points, normal))
                    .Where(m => Math.Abs(m.N - panes.N) < 1).Select(m => Box(m).Intersection(m.HeightFt > m.WidthFt ? wide : high)).Where(m => m.Area > 0);
                var outline = CascadedPolygonUnion.Union(parts.Select(p => Box(Envelope.Flatten(p.Piece.Points, normal))).Concat(frame).ToList()).Buffer(0.3, 1).Buffer(-0.3, 1);
                var whole = outline.EnvelopeInternal;
                var shape = panes with { U0 = whole.MinX, U1 = whole.MaxX, Z0 = whole.MinY, Z1 = whole.MaxY };
                var near = doors.Where(d => d.First.Source == parts[0].Piece.Source).Select(d => (Door: d, Leaf: Envelope.Flatten(d.First.Points, normal)))
                    .Where(d => Math.Abs(d.Leaf.N - shape.N) < 2).ToList();
                var cut = near.Where(d => outline.Intersection(Box(d.Leaf)).Area > 0).ToList();
                var left = cut.Aggregate(outline, (rest, d) => rest.Difference(Box(d.Leaf)));
                var area = cut.Count > 0 && left.Buffer(-FrameFt / 2).IsEmpty ? 0 : left.Area;
                holes.Add(new(parts.Select(p => p.Piece).ToList(), normal, 90, parts[0].From, parts[0].Wall, shape, shape.WidthFt, shape.HeightFt, area, "unit", HalfDepth(parts[0].Wall, shape)) { Doors = cut.Select(d => d.Door).ToList() });
            }
            return holes;

            static Element? Outermost(Element element) => (element is FamilyInstance { SuperComponent: { } outer } ? Outermost(outer) : null)
                ?? (element.Category is { } c && Holes.Contains(c.BuiltInCategory) ? element : null);
            static Geometry Box(FlatShape s) => new GeometryFactory().ToGeometry(new NetTopologySuite.Geometries.Envelope(s.U0, s.U1, s.Z0, s.Z1));
        }

        private static double HalfDepth(Piece? wall, FlatShape shape) =>
            Math.Max(0.15, wall?.Element is Wall { Width: > 0 } w ? w.Width / 2 : Math.Min(shape.DepthFt, 1.5) / 2);

        private double MidPlane(Piece wall, FlatShape shape, double[] normal)
        {
            if (wall.Element is not Wall { Location: LocationCurve { Curve: Line line } } || wall.Triangles.Length == 0) return shape.N;
            var whole = Envelope.Flatten(wall.Points, normal);
            return whole.DepthFt < 2 ? whole.N : shape.N;
        }

        private (double[] Normal, Piece? Wall, string From) Facing(Piece piece)
        {
            var (x, y) = ((piece.Box.MinX + piece.Box.MaxX) / 2, (piece.Box.MinY + piece.Box.MaxY) / 2);
            var host = piece.Element is FamilyInstance { Host: Wall wall } && this._byElement.TryGetValue((piece.Source, wall.Id), out var known) ? known : null;
            var hostElement = (piece.Element as FamilyInstance)?.Host as Wall;
            if (hostElement?.Location is LocationCurve { Curve: { } curve } && this.Tangent(piece.Source, curve, x, y) is { } tangent)
                return ([-tangent[1], tangent[0]], host, "host-wall");
            var z = (piece.Box.MinZ + piece.Box.MaxZ) / 2;
            var beside = this._pieces.Where(p => Walls.Contains(p.Category) && p.Box.MinZ < z + 1 && p.Box.MaxZ > z - 1 && HorizontalSlice.OverlapsXy(p.Box, piece.Box.Expand(0.5))).ToList();
            var cut = beside.SelectMany(w => HorizontalSlice.Pieces(w.Triangles, 0, w.Triangles.Length, w.Box, z, z + 0.1) ?? []).ToList();
            var reach = (Math.Max(piece.Box.MaxX - piece.Box.MinX, piece.Box.MaxY - piece.Box.MinY) / 2) + 1;
            return Envelope.WallDirection(cut, x, y, reach) is { } across
                ? (across, beside.OrderByDescending(w => Overlap(w.Box, piece.Box)).First(), "wall-beside")
                : (Envelope.ThinDirection(piece.Points), null, "own-shape");

            static double Overlap(Aabb a, Aabb b) =>
                (Math.Min(a.MaxX, b.MaxX) - Math.Max(a.MinX, b.MinX)) + (Math.Min(a.MaxY, b.MaxY) - Math.Max(a.MinY, b.MinY));
        }

        private double[]? Tangent(int source, Curve curve, double x, double y)
        {
            using var placed = curve.CreateTransformed(this._world.Sources.First(s => s.Index == source).Transform);
            var ends = placed.Tessellate();
            var nearest = Enumerable.Range(0, ends.Count - 1).OrderBy(i => {
                var middle = (ends[i] + ends[i + 1]) / 2;
                return ((middle.X - x) * (middle.X - x)) + ((middle.Y - y) * (middle.Y - y));
            }).First();
            var along = ends[nearest + 1] - ends[nearest];
            var length = Math.Sqrt((along.X * along.X) + (along.Y * along.Y));
            return length < 1e-6 ? null : [along.X / length, along.Y / length];
        }

        private OutdoorPlan PlanAt(double z, bool slabs = false)
        {
            if (this._plans.TryGetValue((z, slabs), out var known)) return known;
            var walls = this._pieces.Where(p => Walls.Contains(p.Category) || (slabs && Shell.Contains(p.Category))).Concat(this._plain.Where(p => slabs || p.Element is not FamilyInstance { Host: RoofBase })).Where(p => p.Box.MinZ <= z && p.Box.MaxZ >= z).ToList();
            var cuts = walls.Select(w => (w.Index, Rings: HorizontalSlice.Pieces(w.Triangles, 0, w.Triangles.Length, w.Box, z, z + 0.05) ?? Enumerable.Empty<double[]>()));
            var plugs = this._holes.Where(h => h.Tilt > 60 && h.Shape.Z0 - 0.5 <= z && h.Shape.Z1 + 0.5 >= z).Select(h => (h.First.Index,
                Rings: new[] { -h.HalfDepth, 0, h.HalfDepth }.Select(out_ => h.At(-0.5, out_).Concat(h.At(0.5, out_)).ToArray())));
            return this._plans[(z, slabs)] = new(this._extent.MinX, this._extent.MinY, this._extent.MaxX, this._extent.MaxY, cuts.Concat(plugs),
                (x, y) => !this._cover.FirstHitAlongRay(new Vec3(x, y, z), Vec3.UnitZ, ReachFt, t => Overhead.Contains(this._pieces[t.Prim].Category), out _, out _));
        }

        private EnvelopeOpening? ReadHole(Hole hole, IReadOnlyList<EnvelopeRegion> read, List<Hole> between, List<(Hole Hole, string Reason)> elsewhere)
        {
            var problems = new List<string>();
            var skylight = hole.Tilt <= 60;
            var beyond = Beyond.Unresolved;
            var n = hole.Normal;
            var inward = new List<Region?>();
            if (skylight)
            {
                beyond = Beyond.Outdoors;
                inward = Along(0).Select(p => this.RegionUnder(p.First(), hole.Shape.Z0 - 0.5)).ToList();
            }
            else
            {
                List<List<Region?>> Side(int sign) => Along(sign).Select(path => path.Select(p => this.RegionUnder(p, hole.MidZ)).ToList()).ToList();
                var (deepFront, deepBack) = (Side(1), Side(-1));
                var (hitsFront, hitsBack) = (deepFront.Sum(p => p.Count(r => r is not null)), deepBack.Sum(p => p.Count(r => r is not null)));
                var sameRoom = deepFront.SelectMany(p => p).OfType<Region>().Intersect(deepBack.SelectMany(p => p).OfType<Region>()).Any();
                List<Region?> Nearest(List<List<Region?>> side, int hits, int across) =>
                    side.Select(p => sameRoom && hits * 2 <= across ? null : p.FirstOrDefault(r => r is not null)).ToList();
                var (front, back) = (Nearest(deepFront, hitsFront, hitsBack), Nearest(deepBack, hitsBack, hitsFront));
                var (seenFront, seenBack) = (front.Count(r => r is not null), back.Count(r => r is not null));
                if (Math.Min(seenFront, seenBack) > 1 || (seenFront > 0 && seenFront == seenBack)) { between.Add(hole); return null; }
                var (inFront, behind) = (seenFront > seenBack, seenBack > seenFront);
                var middle = hole.At(0, 0);
                var plan = this.PlanAt(CutOf(hole.MidZ));
                var sides = plan.Sides(middle[0], middle[1], n[0], n[1], hole.HalfDepth, inFront, behind);
                var flip = inFront || (!behind && sides.Back == PlanSide.Outdoors);
                var outer = flip ? sides.Back : sides.Front;
                inward = flip ? front : back;
                if (flip) n = [-n[0], -n[1]];
                if (outer == PlanSide.Unproven && plan.ReachesSky(middle[0], middle[1], n[0], n[1], hole.HalfDepth)) outer = PlanSide.Outdoors;
                beyond = outer switch { PlanSide.Outdoors => Beyond.Outdoors, PlanSide.Enclosed => Beyond.Enclosed, _ => Beyond.Unresolved };
                if (beyond == Beyond.Unresolved) problems.Add(outer == PlanSide.Unproven
                    ? "Straight out is covered space that air can reach, so it may be outdoors." : "The other side could not be read from the walls.");
            }
            var regions = inward.OfType<Region>().GroupBy(r => r).Select(g => (Region: g.Key, Share: (double)g.Count() / inward.Count)).ToList();
            if (regions.Count == 0)
            {
                var floors = this._regions.Select(r => r.FloorZ).Distinct().Where(z => z <= hole.MidZ).ToList();
                var why = floors.Count == 0 ? "It is below every region's floor."
                    : hole.MidZ > floors.Max() + 14 ? "It is more than 14 ft above the nearest region floor below it."
                    : !this.NearRegion(hole) ? "No region is within 15 ft of it in plan."
                    : beyond == Beyond.Enclosed ? "No region is inside it, and the other side is an enclosed space."
                    : beyond != Beyond.Outdoors ? "No region is inside it, and the other side is unresolved." : null;
                if (why is not null) { elsewhere.Add((hole, why)); return null; }
                problems.Add("No region was found inside this opening.");
            }
            var frame = this._frames.FirstOrDefault(f => f.Source == hole.First.Source);
            if (frame is null) problems.Add("Its model has no walls to take north from.");
            var top = ((hole.Shape.Z0 + hole.Shape.Z1) / 2) + (hole.Height / 2);
            var overhang = skylight || beyond != Beyond.Outdoors ? null : Envelope.Overhang(r => {
                var at = hole.At(0, 0);
                var hits = this._cover.Column(at[0] + (n[0] * r), at[1] + (n[1] * r), top - 0.25, 1, ReachFt, i => Slabs.Contains(this._pieces[i].Category));
                return hits.Count == 0 ? null : hits[0].Z - top;
            }, hole.HalfDepth);
            var glass = hole.Pieces.Select(this.GlassSqft).ToList();
            var glassSqft = glass.All(g => g is null) ? (double?)null : glass.Sum(g => g ?? 0);
            var kind = hole.First.Category == BuiltInCategory.OST_Doors ? DoorKind(hole, glassSqft) : skylight ? OpeningKind.Skylight : OpeningKind.Window;
            if (kind == OpeningKind.Unresolved) problems.Add("The door's glass could not be read from its materials or name.");
            if (kind == OpeningKind.Window && hole.SizeFrom == "shape" && glassSqft is null) problems.Add("No glass or stated size was found, so the size is the family's whole outline.");
            var floorZ = regions.OrderByDescending(r => r.Share).Select(r => (double?)r.Region.FloorZ).FirstOrDefault();
            var centre = hole.At(0, 0);
            return new(hole.First.Element.UniqueId, hole.First.Source, hole.First.Element.Id.Value(), kind, this.UseType(hole.First),
                hole.Wall is null ? null : this.UseType(hole.Wall),
                regions.Select(r => new EnvelopeOpeningRegion(r.Region.Id, Math.Round(r.Share, 2), skylight ? null : FaceFor(read.First(x => x.Id == r.Region.Id), n, centre))).ToList(),
                beyond, Math.Round(hole.Width, 3), Math.Round(hole.Height, 3), Math.Round(hole.Area, 2), hole.SizeFrom,
                floorZ is { } level ? Math.Round(top - hole.Height - level, 2) : null,
                frame is null || beyond == Beyond.Unresolved || (skylight && hole.Tilt < 3) ? null : Math.Round(Envelope.Azimuth(n[0], n[1], frame.PlanUpAzimuthDegrees), 1),
                skylight ? Math.Round(hole.Tilt, 1) : 90, hole.DirectionFrom,
                skylight || beyond != Beyond.Outdoors ? null : overhang?.DepthFt ?? 0, overhang is { } o ? Math.Round(o.AboveFt, 2) : null,
                glassSqft is { } sqft ? Math.Round(sqft, 2) : null, [centre[0], centre[1], hole.MidZ], problems,
                hole.Pieces.SelectMany(p => p.Parts).Where(e => Holes.Contains(e.Category.BuiltInCategory)).Select(e => e.UniqueId).ToList());

            IEnumerable<IEnumerable<double[]>> Along(int sign) => Enumerable.Range(0, 5).Select(i => -0.4 + (0.2 * i))
                .Select(t => sign == 0 ? new[] { hole.At(t, 0) }.AsEnumerable() : Enumerable.Range(0, 7).Select(k => hole.At(t, sign * (hole.HalfDepth + 0.4 + (k * 0.5)))));
        }

        private static bool SamePlace(Hole a, Hole b)
        {
            if (a.First.Source != b.First.Source || !a.First.Box.Expand(2).Overlaps(b.First.Box) || Math.Abs((a.Normal[0] * b.Normal[0]) + (a.Normal[1] * b.Normal[1])) < 0.99) return false;
            var middle = b.At(0, 0);
            var from = a.At(0, 0);
            var (along, off) = (((middle[1] - from[1]) * a.Normal[0]) - ((middle[0] - from[0]) * a.Normal[1]), ((middle[0] - from[0]) * a.Normal[0]) + ((middle[1] - from[1]) * a.Normal[1]));
            var wide = Math.Min(a.Width, b.Width) - Math.Max(0, Math.Abs(along) - (Math.Abs(a.Width - b.Width) / 2));
            var high = Math.Min(a.Shape.Z1, b.Shape.Z1) - Math.Max(a.Shape.Z0, b.Shape.Z0);
            return Math.Abs(off) < 2 && wide > 0 && high > 0 && wide * high > 0.5 * Math.Min(a.Width * a.Shape.HeightFt, b.Width * b.Shape.HeightFt);
        }

        private bool NearRegion(Hole hole)
        {
            var at = hole.At(0, 0);
            return this._regions.Any(r => at[0] > r.Box.MinX - 15 && at[0] < r.Box.MaxX + 15 && at[1] > r.Box.MinY - 15 && at[1] < r.Box.MaxY + 15);
        }

        private Region? RegionUnder(double[] p, double z) =>
            this._regions.Where(r => r.FloorZ <= z).OrderByDescending(r => r.FloorZ).FirstOrDefault(r => r.Contains(p[0], p[1])
                && !this._cover.Column(p[0], p[1], z, -1, z - r.FloorZ, i => Slabs.Contains(this._pieces[i].Category) || Grounds.Contains(this._pieces[i].Category)).Any(h => h.Z > r.FloorZ + 2)
                && (z < r.FloorZ + this._usualCeiling[r] || this._cover.Column(p[0], p[1], z, 1, ReachFt, i => Overhead.Contains(this._pieces[i].Category)).Count > 0));

        private static string? FaceFor(EnvelopeRegion region, double[] n, double[] centre) =>
            region.Faces.Select(f => (Face: f, Along: Direction(f))).Where(f => f.Face.LengthFt > 0.3)
                .Select(f => {
                    var (dx, dy) = (centre[0] - f.Face.From[0], centre[1] - f.Face.From[1]);
                    var (t, off) = ((dx * f.Along[0]) + (dy * f.Along[1]), Math.Abs((dx * f.Along[1]) - (dy * f.Along[0])));
                    var past = Math.Max(0, Math.Max(-t, t - f.Face.LengthFt));
                    return (f.Face.Id, Miss: off + past, Square: Math.Abs((f.Along[0] * n[0]) + (f.Along[1] * n[1])));
                }).Where(f => f.Square < 0.2 && f.Miss < 4).OrderBy(f => f.Miss).Select(f => f.Id).FirstOrDefault();

        private static double[] Direction(EnvelopeFace face)
        {
            var (x, y) = (face.To[0] - face.From[0], face.To[1] - face.From[1]);
            var length = Math.Sqrt((x * x) + (y * y));
            return [x / length, y / length];
        }

        private static OpeningKind DoorKind(Hole hole, double? glassSqft) =>
            glassSqft is { } sqft ? sqft >= 0.5 * hole.Area ? OpeningKind.GlassDoor : OpeningKind.OpaqueDoor
            : Glass.IsMatch(NameOf(hole.First.Element)) ? OpeningKind.GlassDoor : OpeningKind.Unresolved;

        private double? GlassSqft(Piece piece)
        {
            var area = piece.Parts.Sum(part => part.GetMaterialIds(false).Select(part.Document.GetElement).OfType<Material>()
                .Where(m => m.Transparency >= GlassTransparency || Glass.IsMatch(m.Name)).Sum(m => part.GetMaterialArea(m.Id, false)));
            return area > 0 ? area / 2 : null;
        }

        private Piece WallBehind(Piece piece) =>
            piece.Element is FamilyInstance { Host: Wall wall } && this._byElement.TryGetValue((piece.Source, wall.Id), out var host) ? host : piece;

        private string UseType(Piece piece)
        {
            var type = piece.Element.Document.GetElement(piece.Element.GetTypeId()) as ElementType;
            var key = type is null ? $"{piece.Source}:untyped {piece.Element.Category?.Name}" : $"{piece.Source}:{type.UniqueId}";
            if (type is not null) this._types[key] = (piece.Source, type);
            return key;
        }
    }

    private static double CutOf(double z) => (Math.Round(z * 2) / 2) + 0.07;

    private static string NameOf(Element element) =>
        element.Document.GetElement(element.GetTypeId()) is ElementType type ? $"{type.FamilyName} {type.Name}" : $"{element.Category?.Name} {element.Name}".Trim();

    private static (double? Width, double? Height, string From) SizeOf(Piece piece, double shapeWidth, double shapeHeight)
    {
        var type = piece.Element.Document.GetElement(piece.Element.GetTypeId());
        double? Number(string name) => new[] { piece.Element, type }.Select(e => e?.LookupParameter(name))
            .Where(p => p is { StorageType: StorageType.Double, HasValue: true }).Select(p => (double?)p!.AsDouble()).FirstOrDefault(v => v > 0.2);
        return Number("Width") is { } w && Number("Height") is { } h && w < shapeWidth * 2 && h < shapeHeight * 2 && w > shapeWidth / 2 && h > shapeHeight / 2
            ? (w, h, "type") : (null, null, "shape");
    }

    private static EnvelopeFrame FrameOf(WorldSource source, double wallFeet)
    {
        var location = source.Document.ActiveProjectLocation;
        var inverse = source.Transform.Inverse;
        var here = location.GetProjectPosition(inverse.OfPoint(XYZ.Zero));
        var up = location.GetProjectPosition(inverse.OfPoint(XYZ.BasisY));
        var site = location.GetSiteLocation();
        var (latitude, longitude) = (site.Latitude * 180 / Math.PI, site.Longitude * 180 / Math.PI);
        var address = source.Document.ProjectInformation?.Address?.Trim() ?? "";
        var unset = (Math.Abs(latitude) < 0.01 && Math.Abs(longitude) < 0.01)
            || (latitude is > 42.1 and < 42.5 && longitude is > -71.4 and < -70.9) || string.IsNullOrWhiteSpace(site.PlaceName) || site.PlaceName.Contains("Default");
        return new(source.Index, source.Name, source.LinkInstanceId, Degrees(source.Transform.BasisX.Y, source.Transform.BasisX.X), Math.Round(here.Angle * 180 / Math.PI, 2),
            Math.Round(Envelope.Azimuth(up.EastWest - here.EastWest, up.NorthSouth - here.NorthSouth, 0), 2),
            site.PlaceName ?? "", address, Math.Round(latitude, 4), Math.Round(longitude, 4), unset, wallFeet);

        static double Degrees(double y, double x) => Math.Round(Math.Atan2(y, x) * 180 / Math.PI, 2);
    }

    private static EnvelopeType TypeOf(string id, int source, ElementType type)
    {
        var layers = (type as HostObjAttributes)?.GetCompoundStructure()?.GetLayers()
            .Select(l => new EnvelopeLayer(l.Function.ToString(), Math.Round(l.Width * 12, 3), type.Document.GetElement(l.MaterialId)?.Name ?? "")).ToList();
        var ratings = type.Parameters.Cast<Parameter>().Where(p => p.HasValue && p.Id.Value() > 0)
            .Select(p => (Name: p.Definition.Name, Match: Rating.Match(p.Definition.Name), Parameter: p)).Where(p => p.Match.Success)
            .Select(p => (p.Name, Kind: p.Match.Groups["u"].Success ? "u" : "shgc", Value: Value(p.Parameter)))
            .Where(p => p.Value is > 0 and < 10).Select(p => new EnvelopeRating(p.Kind, Math.Round(p.Value!.Value, 3), $"type parameter {p.Name}")).ToList();
        return new(id, source, type.Category?.Name ?? "", type.FamilyName, type.Name, layers ?? [], ratings);

        static double? Value(Parameter p) => p.StorageType switch {
            StorageType.Double when p.Definition.GetDataType() == SpecTypeId.HeatTransferCoefficient =>
                UnitUtils.ConvertFromInternalUnits(p.AsDouble(), UnitTypeId.BritishThermalUnitsPerHourSquareFootDegreeFahrenheit),
            StorageType.Double => p.AsDouble(),
            StorageType.String when double.TryParse(p.AsString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var number) => number,
            _ => null
        };
    }
}
