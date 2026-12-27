using Pe.Revit.Parameters;
using Pe.Shared.Product;
using System.Security.Cryptography;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Revit.Failures;
using Pe.Revit.Public.Db;
using Serilog;
using System.Threading;
using PartitionVerbs = Pe.Revit.Partition.Verbs;

namespace Pe.Revit.Takeoff;

public sealed class RoomsViewMissingException()
    : InvalidOperationException("That view is not in this document.");

public sealed class RoomsTraceUnavailableException(string message, bool unpartitioned) : InvalidOperationException(message)
{
    public bool Unpartitioned { get; } = unpartitioned;
}

public sealed record RoomsPlan(
    IReadOnlyList<ExistingRegion> Locked,
    IReadOnlyList<(RoomResult Room, ExistingRegion Region)> Keep,
    IReadOnlyList<ExistingRegion> Delete,
    IReadOnlyList<RoomResult> Create,
    IReadOnlyList<ResidueResult> CreateHeld,
    RoomResult? Redesignate = null);

public static class RoomsRerun
{
    public const string LockedPrefix = Pe.Revit.Partition.RoomProposal.LockedPrefix;

    public const double SoleFaceShare = 0.99;

    private static RoomResult? SoleFace(IReadOnlyList<RoomResult> accepted, IReadOnlyList<ResidueResult> held) =>
        (accepted, held) switch
        {
            ([var room], _) => room,
            ([], [var residue]) => new RoomResult {
                Partition = residue.Partition, Id = residue.Id, RawSqft = residue.RawSqft, LabelX = residue.LabelX,
                LabelY = residue.LabelY, MeanCeilingFt = residue.MeanCeilingFt, Polygon = residue.Polygon, Holes = residue.Holes,
            },
            _ => null,
        };

    public static RegionProvenance Redesignated(RegionProvenance provenance, string zone, RoomResult sole, string geometryHash) =>
        provenance with
        {
            Zone = zone,
            OriginalTrace = null,
            Partition = sole.Partition is { } p ? p with { Disposition = Pe.Revit.Partition.Disposition.Accepted, Reason = null } : null,
            GeometryHash = provenance.GeometryHash ?? geometryHash,
        };

    public static string? ZoneOf(string uniqueId, RegionProvenance provenance, Func<string, bool> isLiveZone) =>
        provenance.Zone is { } zone && (zone == uniqueId || isLiveZone(zone)) ? zone : null;

    public static bool IsLocked(Pe.Revit.Partition.Room? room) =>
        room?.Proposal?.IsLocked == true;

    public static RoomsPlan Plan(
        IReadOnlyList<ExistingRegion> existing,
        IReadOnlyList<ExistingRegion> existingHeld,
        IReadOnlyList<ExistingRegion> locked,
        IReadOnlyList<RoomResult> accepted,
        IReadOnlyList<ResidueResult> held,
        double? zoneSqft)
    {
        var lockedIds = locked.Select(r => r.ElementId).ToHashSet();
        if (existing.Concat(existingHeld).Any(r => lockedIds.Contains(r.ElementId)))
            throw new InvalidOperationException("a locked region is also a rerun candidate");
        if (locked.Count == 0 && SoleFace(accepted, held) is { } only &&
            only.Partition?.Reason != Pe.Revit.Partition.Reasons.Rejected && only.RawSqft >= SoleFaceShare * zoneSqft)
            return new RoomsPlan([], [], [.. existing, .. existingHeld], [], [], only);
        var rebind = ZoneMaterializer.Rebind(accepted.Where(r => !IsLocked(r.Partition)).ToList(), existing);
        return new RoomsPlan(
            locked,
            rebind.Matched,
            [.. rebind.Orphaned, .. existingHeld],
            rebind.Unmatched,
            held.Where(r => !IsLocked(r.Partition)).ToList());
    }
}

public sealed record MergeMember(
    string UniqueId, long View, string Role, string? Zone, double Sqft, List<List<double[]>> Loops, TakeoffRhvacLink? Rhvac);

public sealed record MergePlan(
    List<double[]> Outer, List<List<double[]>> Holes, string Zone, MergeMember Largest, TakeoffRhvacLink? Rhvac);

public static class RoomsMerge
{
    private const double SeamFt = Kernel.WeldFt;

    public static MergePlan Plan(long view, IReadOnlyList<MergeMember> members)
    {
        if (members.Count < 2) throw new InvalidOperationException("rooms.merge needs two or more regions");
        if (members.Select(m => m.UniqueId).Distinct().Count() != members.Count)
            throw new InvalidOperationException("rooms.merge names a region twice");
        if (members.FirstOrDefault(m => m.View != view) is { } off)
            throw new InvalidOperationException($"region {off.UniqueId} is not on the merge view");
        if (members.FirstOrDefault(m => m.Role is not (TakeoffRecords.RoleRoomRegion or TakeoffRecords.RoleHeldResidue)) is { } zone)
            throw new InvalidOperationException($"region {zone.UniqueId} is a zone; rooms.merge takes rooms and held regions");
        if (members.FirstOrDefault(m => m.Zone == null) is { } loose)
            throw new InvalidOperationException($"region {loose.UniqueId} is in no zone");
        if (members.Select(m => m.Zone).Distinct().Count() != 1)
            throw new InvalidOperationException("rooms.merge takes regions of one zone");
        var links = members.Where(m => m.Rhvac != null).GroupBy(m => (m.Rhvac!.Identifier, m.Rhvac.FileIdentity)).ToList();
        if (links.Count > 1)
            throw new InvalidOperationException("the regions carry different RHVAC links; unlink all but one first");
        var (outer, holes) = Union(members.Select(m => m.Loops));
        var largest = members.OrderByDescending(m => m.Sqft).First();
        return new MergePlan(outer, holes, members[0].Zone!, largest, largest.Rhvac ?? links.SingleOrDefault()?.First().Rhvac);
    }

    public static RegionProvenance Provenance(MergePlan plan, IReadOnlyList<string> merged, double sqft, string geometryHash) =>
        new(plan.Zone, Rooms.RunDrawn, "", sqft)
        {
            GeometryHash = geometryHash, Flags = [Rooms.FlagPerson, Rooms.FlagMerged], MergedFrom = [.. merged], Rhvac = plan.Rhvac,
        };

    public static (List<double[]> Outer, List<List<double[]>> Holes) Union(IEnumerable<List<List<double[]>>> members)
    {
        var parts = members.Select(loops => new ZoneScope { Loops = loops }.ExactGeometry()).ToList();
        var union = NetTopologySuite.Operation.OverlayNG.OverlayNGRobust.Union(parts[0].Factory.BuildGeometry(parts));
        var mitre = new NetTopologySuite.Operation.Buffer.BufferParameters { JoinStyle = NetTopologySuite.Operation.Buffer.JoinStyle.Mitre };
        var closed = union.Buffer(SeamFt, mitre).Buffer(-SeamFt, mitre);
        if (closed is not NetTopologySuite.Geometries.Polygon polygon)
            throw new InvalidOperationException($"the regions do not make one polygon ({closed.NumGeometries} pieces); merge rooms that touch");
        return (Ring(polygon.Shell, ccw: true), polygon.Holes.Select(hole => Ring(hole, ccw: false)).ToList());
    }

    private static List<double[]> Ring(NetTopologySuite.Geometries.LinearRing ring, bool ccw)
    {
        var points = ring.Coordinates.Take(ring.Coordinates.Length - 1).Select(c => new[] { c.X, c.Y }).ToList();
        if (NetTopologySuite.Algorithm.Orientation.IsCCW(ring.CoordinateSequence) != ccw) points.Reverse();
        return points;
    }
}

public static class Rooms
{
    public const string RunDrawn = "drawn";
    public const string FlagStale = "stale";
    public const string FlagAuthored = "authored";
    public const string FlagPerson = "person";
    public const string FlagMerged = "merged";

    private const double WallWindowFt = 1.0;

    private const double DesignationInsetFt = 2.0;

    private const double ZoneInteriorWallFt = 4.0;

    private const double ZoneTieBreakSqft = 300.0;

    public static RoomsSnapshotData Roster(Document doc)
    {
        var read = RoomsRegionRecord.Read(doc);
        return new(Levels(doc), [], read.Refusal is { } reason ? [new(null, RoomsRegionRecord.Owner.Name, reason)] : [],
            TrackedRegionIds: read.Refusal is null
            ? read.Value?.Regions.Keys.Where(id => doc.GetElement(id) is FilledRegion).ToList() ?? []
            : null);
    }

    private static IEnumerable<ViewPlan> PlanViews(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(v => !v.IsTemplate && v.GenLevel != null);

    private static List<RoomsLevel> Levels(Document doc)
    {
        var levels = PlanViews(doc).GroupBy(v => v.GenLevel.Name)
            .Select(g => new RoomsLevel(g.Key, g.First().GenLevel.ProjectElevation,
                g.Select(v => new RoomsPlanView(v.UniqueId, v.Name, v.ViewType.ToString()))
                    .OrderBy(v => v.Name, StringComparer.Ordinal).ThenBy(v => v.Type, StringComparer.Ordinal)
                    .ThenBy(v => v.UniqueId, StringComparer.Ordinal).ToList()))
            .OrderBy(l => l.Elevation).ThenBy(l => l.Name, StringComparer.Ordinal).ToList();
        return levels;
    }

    public static RoomsSnapshotData Snapshot(Document doc, string? viewId = null) => Snapshot(doc, viewId, null);

    internal static RoomsSnapshotData Snapshot(Document doc, string? viewId, string? traceRoot)
    {
        var plans = (viewId is null ? PlanViews(doc) : [LevelView(doc, viewId)]).ToDictionary(v => v.Id);
        var levels = Levels(doc);
        var read = RoomsRegionRecord.Read(doc);
        if (read.Value is not { } record)
            return new(levels, [], read.Refusal is { } reason ? [new(null, RoomsRegionRecord.Owner.Name, reason)] : []);
        var regions = new List<RoomsRegion>();
        var unreadable = new List<TakeoffUnreadableBlob>();
        foreach (var fr in record.Regions.Keys.Select(id => doc.GetElement(id)).OfType<FilledRegion>()
                     .Where(fr => plans.ContainsKey(fr.OwnerViewId)).OrderBy(fr => fr.Id.Value()))
        {
            var plan = plans[fr.OwnerViewId];
            try { if (Region(doc, record, fr, plan, traceRoot) is { } region) regions.Add(region); }
            catch (Exception ex) when (viewId is null && ex is not OperationCanceledException)
            {
                unreadable.Add(new(fr.Id.Value(), "Boundary", $"Region {fr.Id.Value()} cannot be read: {ex.Message}", plan.UniqueId));
            }
        }
        return new RoomsSnapshotData(levels, regions, unreadable);
    }

    private static RoomsRegion? Region(Document doc, RoomsRegionRecord record, FilledRegion fr, ViewPlan plan, string? traceRoot)
    {
        var (role, fields, stored) = record[fr.UniqueId]!;
        var provenance = record.ProjectOriginal(stored, traceRoot);
        var loops = TakeoffAtlas.Boundaries(fr);
        if (loops.Count == 0) return null;
        var outer = loops.OrderByDescending(loop => Math.Abs(Kernel.Shoelace(loop))).First();
        bool touched = Touched(provenance, loops);
        return new RoomsRegion(
            fr.Id.Value(), fr.UniqueId, plan.UniqueId, plan.GenLevel.Name,
            role switch
            {
                TakeoffRecords.RoleZoningRegion => "zone",
                TakeoffRecords.RoleRoomRegion => "room",
                _ => "held",
            },
            RoomsRerun.ZoneOf(fr.UniqueId, provenance, zone => IsZone(doc, record, plan.Id, zone)),
            provenance.Flags.Contains(FlagPerson) ? "person" : provenance.RunId == RunDrawn ? "inferred" : null,
            fields.Name ?? "", fields.Type ?? "",
            fields.CeilingFt, fields.People, fields.LightingW,
            fields.EquipSensible, fields.EquipLatent, fields.VentilationCfm,
            Sqft(fr, loops), outer, loops.Where(loop => !ReferenceEquals(loop, outer)).ToList(),
            !touched && provenance.Partition is { } p ? [p.LabelX, p.LabelY] : Interior(loops),
            provenance.RunId, provenance.OriginalUnavailable ? RoomsRunTraces.OriginalUnavailable : provenance.Partition?.Reason,
            touched, role != TakeoffRecords.RoleZoningRegion && Locked(provenance, loops),
            provenance.Flags.Contains(FlagStale), provenance.MergedFrom);
    }

    public static string Designate(IEnumerable<double[]> kneePieces, List<List<double[]>> loops, double sqft)
    {
        var box = Box(loops, WallWindowFt);
        var near = kneePieces.Where(piece => Intersects(FlatBox(piece), box)).ToList();
        if (near.Count == 0)
            return sqft > ZoneTieBreakSqft ? TakeoffRecords.RoleZoningRegion : TakeoffRecords.RoleRoomRegion;
        var core = new ZoneScope { Loops = loops }.ExactGeometry().Buffer(-DesignationInsetFt);
        if (!core.IsEmpty)
        {
            var interior = near.Select(Pairs).Where(pts => pts.Count >= 2)
                .Sum(pts => core.Factory.CreateLineString(
                        pts.Select(pt => new NetTopologySuite.Geometries.Coordinate(pt[0], pt[1])).ToArray())
                    .Intersection(core).Length);
            if (interior >= ZoneInteriorWallFt) return TakeoffRecords.RoleZoningRegion;
        }
        return TakeoffRecords.RoleRoomRegion;
    }

    public static RoomsPartitionResult Partition(Document doc, RoomsPartitionRequest request,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var phase = "Prepare";
        double phaseStart = 0;
        int zonesDone = 0;
        int? zonesTotal = null;
        long? zoneId = null;
        Log.Information("Rooms partition {View} started {Phase}", request.View, phase);

        void EndPhase() => Log.Information(
            "Rooms partition {View} finished {Phase} in {ElapsedMs:F3} ms, zone {ZoneId}, {ZonesDone}/{ZonesTotal} done",
            request.View, phase, sw.Elapsed.TotalMilliseconds - phaseStart, zoneId, zonesDone, zonesTotal);

        void BeginPhase(string next)
        {
            EndPhase();
            phase = next;
            phaseStart = sw.Elapsed.TotalMilliseconds;
            Log.Information("Rooms partition {View} started {Phase}, zone {ZoneId}, {ZonesDone}/{ZonesTotal} done",
                request.View, phase, zoneId, zonesDone, zonesTotal);
        }

        var view = LevelView(doc, request.View);
        var level = view.GenLevel;
        var runId = string.IsNullOrWhiteSpace(request.RunId) ? Guid.NewGuid().ToString("N") : request.RunId!;
        if (runId == RunDrawn) throw new InvalidOperationException($"runId '{RunDrawn}' is reserved");
        var record = RoomsRegionRecord.Stage(doc, request.Replacing);
        var onView = new FilteredElementCollector(doc, view.Id).OfClass(typeof(FilledRegion)).Cast<FilledRegion>()
            .OrderBy(fr => fr.Id.Value())
            .Select(fr => (Fr: fr, Loops: TakeoffAtlas.Boundaries(fr), Row: record[fr.UniqueId]))
            .Where(r => r.Loops.Count > 0).ToList();
        var zonesAndUnclassifiedFills = onView.Where(r => r.Row?.Role is null or TakeoffRecords.RoleZoningRegion).ToList();
        if (zonesAndUnclassifiedFills.Count == 0) throw new InvalidOperationException($"draw a zone on '{view.Name}' first");

        var rect = Box(zonesAndUnclassifiedFills.SelectMany(r => r.Loops), 0);
        var capture = new Pe.Revit.Partition.PartitionRequest(0,
            Loops: [[rect.MinX, rect.MinY, rect.MaxX, rect.MinY, rect.MaxX, rect.MaxY, rect.MinX, rect.MaxY]],
            View: view.Id.Value());
        var world = PartitionVerbs.PrepareSpace(doc, capture);
        cancellationToken.ThrowIfCancellationRequested();
        BeginPhase("Capture");
        var captured = PartitionVerbs.Capture(doc, capture, world);
        var knee = captured.Knee.Elements.SelectMany(e => e.Pieces).ToList();

        cancellationToken.ThrowIfCancellationRequested();
        BeginPhase("Designation");
        var zones = new List<(FilledRegion Fr, string UniqueId, List<List<double[]>> Loops, string Label, bool Declared)>();
        var rooms = new List<(FilledRegion Fr, bool Held, ExistingRegion Region, RegionProvenance Provenance)>();
        var adopt = new List<(FilledRegion Fr, string Role, ExistingRegion Region)>();
        foreach (var (fr, loops, row) in onView)
        {
            if (row == null)
            {
                var drawn = new ExistingRegion(fr.Id.Value(), fr.UniqueId, loops, Sqft(fr, loops));
                string designated;
                try { designated = Designate(knee, loops, drawn.Sqft); }
                catch (Exception ex) { throw new InvalidOperationException($"designate {fr.Id}: {ex.GetType().Name} {ex.Message}", ex); }
                adopt.Add((fr, designated, drawn));
                if (designated == TakeoffRecords.RoleZoningRegion)
                    zones.Add((fr, drawn.UniqueId, loops, fr.Id.Value().ToString(CultureInfo.InvariantCulture), false));
                else
                    rooms.Add((fr, false, drawn, new RegionProvenance(null, RunDrawn, "", drawn.Sqft)));
                continue;
            }
            if (row.Role == TakeoffRecords.RoleZoningRegion)
                zones.Add((fr, fr.UniqueId, loops, row.Fields.Name is { Length: > 0 } name
                    ? name : fr.Id.Value().ToString(CultureInfo.InvariantCulture),
                    row.Provenance.Flags.Contains(FlagPerson)));
            else
                rooms.Add((fr, row.Role == TakeoffRecords.RoleHeldResidue,
                    new ExistingRegion(fr.Id.Value(), fr.UniqueId, loops, Sqft(fr, loops)), row.Provenance));
        }
        if (zones.Count == 0) throw new InvalidOperationException($"draw a zone on '{view.Name}' first");

        var zoneIds = zones.Select(z => z.UniqueId).ToHashSet();
        var locked = rooms.Where(r => Locked(r.Provenance, r.Region.Loops)).ToList();
        var machine = rooms.Where(r => !Locked(r.Provenance, r.Region.Loops)).ToList();
        var orphans = machine.Where(r => r.Provenance.Zone is { } zone && !zoneIds.Contains(zone))
            .Select(r => r.Region).ToList();

        var solved = new List<(FilledRegion Zone, string UniqueId, string Label, RoomsPlan Plan)>();
        var holds = new List<string>();
        var failures = new List<string>();
        var bufferedBands = new Pe.Revit.Partition.Solve.BufferedBands(captured);
        try { RoomsRunTraces.PublishCommitted(RoomsRunTraces.Root, record.TraceId, record.Runs.Values); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Log.Warning(ex, "Could not publish an earlier committed rooms trace before {RunId}", runId);
        }
        using var traces = new RoomsRunTraces.Pending(RoomsRunTraces.Root, record.TraceId, view.UniqueId, runId);
        zonesTotal = zones.Count;
        BeginPhase("Solve");
        SolveZones(zones.OrderBy(z => z.Fr.Id.Value()), zone =>
        {
            zoneId = zone.Fr.Id.Value();
            var zoneStart = sw.Elapsed.TotalMilliseconds;
            double probeMs = 0;
            Log.Information("Rooms partition {View} started zone {ZoneId}, {ZonesDone}/{ZonesTotal} done",
                request.View, zoneId, zonesDone, zonesTotal);
            var lockedIn = locked.Where(r =>
            {
                var at = Interior(r.Region.Loops);
                return ZoneScope.ContainsEvenOdd(zone.Loops, at[0], at[1]);
            }).ToList();
            var input = captured with
            {
                ZoneLoops = zone.Loops.Select(Flat).ToArray(),
                Rejected = request.Rejected?.Select(r => Flat([.. r])).ToList(),
                Proposals =
                [
                    .. captured.Proposals,
                    .. lockedIn.Select(r => LockedProposal(r.Region, record[r.Fr.UniqueId]?.Fields.Name ?? "")),
                ],
            };
            Pe.Revit.Partition.PartitionAnswer answer;
            try { answer = PartitionVerbs.Run(doc, input, world, elapsed => probeMs += elapsed, bufferedBands); }
            catch (Exception ex) when (ex is not (Pe.Revit.Partition.PartitionException or OperationCanceledException))
            {
                var frame = new System.Diagnostics.StackTrace(ex).GetFrames()?.Select(f => f.GetMethod()?.DeclaringType?.Name + "." + f.GetMethod()?.Name)
                    .FirstOrDefault(m => m.StartsWith("Solve.") || m.StartsWith("Rooms."));
                var dump = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, $"pe-rooms-{zone.Label}.json");
                Directory.CreateDirectory(Path.GetDirectoryName(dump)!);
                File.WriteAllText(dump, TakeoffJson.Serialize(new RoomsFailureDump(input.ZoneLoops, input.Proposals)));
                failures.Add($"{zone.Label}: {ex.GetType().Name} {ex.Message} at {frame ?? "?"} (inputs {dump})");
                return;
            }
            finally
            {
                zonesDone++;
                Log.Information(
                    "Rooms partition {View} finished zone {ZoneId} in {ElapsedMs:F3} ms including {HeightProbeMs:F3} ms of height probes, {ZonesDone}/{ZonesTotal} done",
                    request.View, zoneId, sw.Elapsed.TotalMilliseconds - zoneStart, probeMs, zonesDone, zonesTotal);
            }
            traces.Write(zone.UniqueId, Newtonsoft.Json.Linq.JObject.Parse(
#if NET8_0_OR_GREATER
                System.Text.Json.JsonSerializer.Serialize(
                    new RoomsZoneTraceEnvelope(zone.UniqueId, zone.Label, answer.Trace, answer.Accounting),
                    TraceStjOptions)
#else
                Newtonsoft.Json.JsonConvert.SerializeObject(
                    new RoomsZoneTraceEnvelope(zone.UniqueId, zone.Label, answer.Trace, answer.Accounting),
                    TraceJson)
#endif
                ));
            if (answer.Hold != null) holds.Add($"{zone.Label}: {answer.Hold}");
            var (accepted, residues) = Results(answer);
            var mine = machine.Where(r => r.Provenance.Zone == zone.UniqueId).ToList();
            solved.Add((zone.Fr, zone.UniqueId, zone.Label, RoomsRerun.Plan(
                mine.Where(r => !r.Held).Select(r => r.Region).ToList(),
                mine.Where(r => r.Held).Select(r => r.Region).ToList(),
                lockedIn.Select(r => r.Region).ToList(), accepted, residues,
                zone.Declared ? null : answer.Accounting.ZoneSqft)));
        }, cancellationToken);

        zoneId = null;
        if (!record.RecordSolvedRun(traces.Reference))
        {
            EndPhase();
            return new(level.Name, runId, zones.Count, 0, 0, 0, 0, 0, failures,
                "No zone solved.", Math.Round(sw.Elapsed.TotalMilliseconds, 3));
        }
        BeginPhase("Materialization");
        foreach (var (fr, role, drawn) in adopt)
            record.Regions.Add(fr.UniqueId, new(role, new RoomFields(), new RegionProvenance(null, RunDrawn, "", drawn.Sqft)
                { GeometryHash = GeometryHash(drawn.Loops) }));
        foreach (var region in orphans.Concat(solved.SelectMany(zone => zone.Plan.Delete)))
            record.Regions.Remove(region.UniqueId);

        var retype = new List<FilledRegion>();
        foreach (var (zoneFr, zone, _, plan) in solved)
        {
            var kept = plan.Keep.Select(k => (k.Region, Room: (RoomResult?)k.Room))
                .Concat(plan.Locked.Select(r => (Region: r, Room: (RoomResult?)null)));
            foreach (var (region, room) in kept)
            {
                var fr = (FilledRegion)doc.GetElement(region.ElementId.ToElementId());
                var isMachine = room != null;
                if (isMachine) retype.Add(fr);
                var row = record[fr.UniqueId]!;
                var fields = row.Fields;
                if (room != null && ProposedName(room, fields.Name ?? "") is { } name)
                    fields = fields with { Name = name };
                var provenance = row.Provenance;
                var wall = WallHash(knee, region.Loops);
                var flags = provenance.Flags.Where(f => f != FlagStale).ToList();
                if (provenance.WallHash != null && provenance.WallHash != wall) flags.Add(FlagStale);
                record.Regions[fr.UniqueId] = row with { Fields = fields, Provenance = provenance with
                {
                    Zone = zone,
                    RunId = isMachine ? runId : provenance.RunId,
                    GeometryHash = provenance.GeometryHash ?? GeometryHash(region.Loops),
                    WallHash = provenance.WallHash ?? wall,
                    Flags = flags,
                } };
            }

            if (plan.Redesignate is { } sole)
            {
                var row = record[zone]!;
                retype.Add(zoneFr);
                var fields = row.Fields;
                if (ProposedName(sole, fields.Name ?? "") is { } name)
                    fields = fields with { Name = name };
                record.Regions[zone] = new(TakeoffRecords.RoleRoomRegion, fields,
                    RoomsRerun.Redesignated(row.Provenance, zone, sole, GeometryHash(TakeoffAtlas.Boundaries(zoneFr))));
            }

        }

        const string failureFlag = "materialization-failure";
        RegionRow NewRoom(string zone, RoomResult room) => new(TakeoffRecords.RoleRoomRegion,
            new RoomFields(Name: ProposedName(room, ""), Type: "hall"), new RegionProvenance(zone, runId, room.Id, room.RawSqft)
                { Flags = room.Flags.ToList(), Partition = room.Partition });
        RegionRow NewHeld(string zone, ResidueResult residue) => new(TakeoffRecords.RoleHeldResidue,
            new RoomFields(), new RegionProvenance(zone, runId, residue.Id, residue.RawSqft) { Partition = residue.Partition });

        var pending = solved.SelectMany(s => s.Plan.Create.Select(room => NewRoom(s.UniqueId, room))
            .Concat(s.Plan.CreateHeld.Select(residue => NewHeld(s.UniqueId, residue))))
            .Select(row => row with { Provenance = row.Provenance with {
                GeometryHash = RoomsRegionRecord.PendingHash, WallHash = RoomsRegionRecord.PendingHash,
                Flags = row.Role == TakeoffRecords.RoleRoomRegion ? [.. row.Provenance.Flags, failureFlag] : row.Provenance.Flags,
            } });
        var obsolete = orphans.Concat(solved.SelectMany(zone => zone.Plan.Delete)).Select(r => r.ElementId.ToElementId()).Distinct().ToList();
        using var transaction = record.BeforeMutation(() => DocumentTx.Begin(doc, "Pe Partition Rooms", DocumentTx.RejectErrors,
            retype.Select(fr => fr.Id).Concat(obsolete).Append(doc.ProjectInformation.Id).ToList()), pending);
        double elevation = level.ProjectElevation;
        var frType = FindOrCreateRegionTypeByName(doc);
        foreach (var fr in retype.Distinct().Where(fr => fr.GetTypeId() != frType.Id))
            fr.ChangeTypeId(frType.Id);
        if (obsolete.Count > 0) doc.Delete(obsolete);

        var created = new List<(FilledRegion Fr, RegionRow Row)>();
        int createdRooms = 0, createdHeld = 0;
        foreach (var (_, zone, label, plan) in solved)
        {
            var unbuildable = new List<ResidueResult>();
            foreach (var room in plan.Create)
            {
                try
                {
                    if (Create(doc, frType, view, elevation, room.Polygon, room.Holes) is not { } fr) continue;
                    created.Add((fr, NewRoom(zone, room)));
                    createdRooms++;
                }
                catch (Exception) when (room.Partition is { } face)
                {
                    unbuildable.Add(new ResidueResult {
                        Partition = face with { Disposition = Pe.Revit.Partition.Disposition.Held, Reason = Pe.Revit.Partition.Reasons.UnbuildableLoop },
                        Id = room.Id, Reason = ResidueReason.Held, RawSqft = room.RawSqft, LabelX = room.LabelX, LabelY = room.LabelY,
                        Polygon = room.Polygon,
                    });
                }
            }
            foreach (var residue in plan.CreateHeld.Concat(unbuildable))
            {
                try
                {
                    if (Create(doc, frType, view, elevation, residue.Polygon, residue.Holes) is not { } fr) continue;
                    created.Add((fr, NewHeld(zone, residue)));
                    createdHeld++;
                }
                catch (Exception ex)
                {
                    failures.Add($"{label} {residue.Id}: {ex.Message}");
                }
            }
        }

        doc.Regenerate();
        foreach (var (fr, row) in created)
        {
            var loops = TakeoffAtlas.Boundaries(fr);
            var provenance = row.Provenance;
            List<string> flags = failures.Count > 0 && row.Role == TakeoffRecords.RoleRoomRegion
                ? [.. provenance.Flags, failureFlag]
                : provenance.Flags;
            record.Regions.Add(fr.UniqueId, row with { Provenance = provenance with
                { GeometryHash = GeometryHash(loops), WallHash = WallHash(knee, loops), Flags = flags } });
        }

        record.Save(doc, replacing: request.Replacing);

        var result = new RoomsPartitionResult(level.Name, runId, zones.Count, createdRooms,
            solved.Sum(s => s.Plan.Keep.Count), solved.Sum(s => s.Plan.Locked.Count),
            orphans.Count + solved.Sum(s => s.Plan.Delete.Count), createdHeld, failures,
            holds.Count > 0 ? string.Join("; ", holds) : null, Math.Round(sw.Elapsed.TotalMilliseconds, 3));
        BeginPhase("Commit");
        _ = transaction.CommitOrThrow();
        traces.MarkCommitted();
        EndPhase();
        try { traces.Publish(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Log.Warning(ex, "Could not publish rooms traces for {RunId} after commit", runId);
        }
        return result;
    }

    internal static void SolveZones<T>(IEnumerable<T> zones, Action<T> solve, CancellationToken cancellationToken)
    {
        foreach (var zone in zones)
        {
            cancellationToken.ThrowIfCancellationRequested();
            solve(zone);
        }
        cancellationToken.ThrowIfCancellationRequested();
    }


#if NET8_0_OR_GREATER
    private static readonly System.Text.Json.JsonSerializerOptions TraceStjOptions = new()
    {
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
        IncludeFields = true,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() }
    };
#endif

    private sealed record RoomsZoneTraceEnvelope(
        string ZoneUniqueId,
        string Label,
        Pe.Revit.Partition.Trace Trace,
        Pe.Revit.Partition.Accounting Accounting);

    private static readonly Newtonsoft.Json.JsonSerializerSettings TraceJson = new()
    {
        ContractResolver = new Newtonsoft.Json.Serialization.CamelCasePropertyNamesContractResolver(),
        Converters = [new Newtonsoft.Json.Converters.StringEnumConverter()],
    };

    public static RoomsTraceData Trace(Document doc, RoomsTraceRequest request)
    {
        var view = LevelView(doc, request.View);
        var record = RoomsRegionRecord.Read(doc).OrThrow();
        var reference = record?.Runs.GetValueOrDefault(view.UniqueId);
        if (reference == null)
            throw new RoomsTraceUnavailableException($"View '{view.Name}' has no committed rooms.partition run.", unpartitioned: true);
        var runId = request.RunId ?? reference.RunId;
        if (runId != reference.RunId)
            throw new RoomsTraceUnavailableException($"Run '{runId}' is not the committed run for '{view.Name}'.", unpartitioned: false);
        if (reference.Zones == 0)
            throw new RoomsTraceUnavailableException($"No zone solved in run '{runId}' for '{view.Name}'.", unpartitioned: false);
        var files = RoomsRunTraces.Find(RoomsRunTraces.Root, record!.TraceId, view.UniqueId, runId, reference);
        if (files.Count == 0)
            throw new RoomsTraceUnavailableException($"Trace for run '{runId}' for '{view.Name}' is not on this machine.", unpartitioned: false);
        var originals = record.Regions.Where(pair => pair.Value.Provenance.RunId == runId
            && doc.GetElement(pair.Key) is FilledRegion fr && fr.OwnerViewId == view.Id
            && record.ProjectOriginal(pair.Value.Provenance).OriginalUnavailable)
            .Select(pair => pair.Key).ToList();
        return new RoomsTraceData(runId, files
            .Select(f => Newtonsoft.Json.JsonConvert.DeserializeObject<RoomsZoneTrace>(File.ReadAllText(f.FullName), TraceJson)!)
            .ToList(), originals.Count == 0 ? null : RoomsRunTraces.OriginalUnavailable, originals);
    }

    public static RoomsDrawResult Draw(Document doc, RoomsDrawRequest request)
    {
        var view = LevelView(doc, request.View);
        var record = RoomsRegionRecord.Stage(doc, request.Replacing);
        var role = RoleOf(request.Role ?? "room");
        if (request.Loops is not { Count: > 0 } || request.Loops.Any(loop => loop is not { Count: >= 3 }))
            throw new InvalidOperationException("draw needs one or more loops of three or more points");
        var outer = request.Loops.OrderByDescending(loop => Math.Abs(Kernel.Shoelace(loop))).First();
        var row = new RegionRow(role, new RoomFields(Name: request.Name), new RegionProvenance(null, RunDrawn, "", double.MinValue)
            { GeometryHash = RoomsRegionRecord.PendingHash, Flags = [FlagPerson] });
        var fr = record.BeforeMutation(() => Create(doc, FindOrCreateRegionTypeByName(doc), view, view.GenLevel.ProjectElevation, outer,
            request.Loops.Where(loop => !ReferenceEquals(loop, outer)).ToList()), [row])
            ?? throw new InvalidOperationException("draw loops are under 1 sf");
        doc.Regenerate();
        var loops = TakeoffAtlas.Boundaries(fr);
        record.Regions.Add(fr.UniqueId, row with { Provenance = row.Provenance with
            { SourceSqft = Sqft(fr, loops), GeometryHash = GeometryHash(loops) } });
        record.Save(doc, replacing: request.Replacing);
        return new RoomsDrawResult(fr.Id.Value(), fr.UniqueId);
    }

    public static RoomsWriteReceipt Write(Document doc, RoomsWriteRequest request)
    {
        if (request.Regions is not { Count: > 0 }) throw new InvalidOperationException("rooms.write needs regions");
        if (request.Regions.Select(r => r.UniqueId).Distinct(StringComparer.Ordinal).Count() != request.Regions.Count)
            throw new InvalidOperationException("rooms.write names a region twice");

        return CommitWrite(request, () =>
        {
            using var transaction = DocumentTx.Begin(doc, "Pe Write Room Fields", DocumentTx.RejectErrors, [doc.ProjectInformation.Id]);
            var record = RoomsRegionRecord.Stage(doc, request.Replacing);
            foreach (var patch in request.Regions)
            {
                var (fr, row) = Resolve(doc, record, patch.UniqueId);
                record.Regions[fr.UniqueId] = Patch(row, patch);
            }
            record.Save(doc, replacing: request.Replacing);
            _ = transaction.CommitOrThrow();
        }, () => RoomsRegionRecord.Read(doc).OrThrow() ?? throw new InvalidOperationException("Committed Rooms record is missing"));
    }

    internal static RoomsWriteReceipt CommitWrite(RoomsWriteRequest request, Action commit, Func<RoomsRegionRecord> readback)
    {
        var cells = request.Regions.SelectMany(patch =>
        {
            var values = WriteCells(patch).ToList();
            if (values.Count == 0) throw new InvalidOperationException($"rooms.write has no fields for '{patch.UniqueId}'");
            return values;
        }).ToList();
        commit();
        var committed = readback();
        return new(cells.Where(cell => committed[cell.UniqueId] is { } row && Equals(cell.Value, CellValue(row, cell.Field))).ToList());
    }

    private static IEnumerable<RoomsWriteCell> WriteCells(RoomsWriteRegion patch)
    {
        var values = TakeoffJson.Object(patch);
        foreach (RoomField field in Enum.GetValues(typeof(RoomField)))
        {
            if (values[field.ToString()] is not Newtonsoft.Json.Linq.JValue { Value: { } value }) continue;
            if (value is double number && (double.IsNaN(number) || double.IsInfinity(number)))
                throw new InvalidOperationException($"rooms.write needs a finite '{field}'");
            yield return new(patch.UniqueId, field, value);
        }
    }

    private static object? CellValue(RegionRow row, RoomField field) => field == RoomField.role
        ? row.Role == TakeoffRecords.RoleZoningRegion ? "zone" : "room"
        : (TakeoffJson.Object(row.Fields)[field.ToString()] as Newtonsoft.Json.Linq.JValue)?.Value;

    internal static RegionRow Patch(RegionRow row, RoomsWriteRegion patch)
    {
        var (role, before, provenance) = row;
        var fields = new RoomFields(patch.Name ?? before.Name, patch.Type ?? before.Type,
            patch.CeilingFt ?? before.CeilingFt, patch.People ?? before.People, patch.LightingW ?? before.LightingW,
            patch.EquipSensible ?? before.EquipSensible, patch.EquipLatent ?? before.EquipLatent,
            patch.VentilationCfm ?? before.VentilationCfm);
        if (patch.Role != null)
        {
            if (role == TakeoffRecords.RoleHeldResidue)
                throw new InvalidOperationException($"held residue '{patch.UniqueId}' takes no room or zone designation");
            role = RoleOf(patch.Role);
            if (!provenance.Flags.Contains(FlagPerson)) provenance = provenance with { Flags = [.. provenance.Flags, FlagPerson] };
        }
        if (role == TakeoffRecords.RoleHeldResidue) provenance = AuthorHeldIfEdited(provenance, before, fields);
        return new(role, fields, provenance);
    }

    public static RoomsMergeResult Merge(Document doc, RoomsMergeRequest request)
    {
        var view = LevelView(doc, request.View);
        var record = RoomsRegionRecord.Stage(doc, request.Replacing);
        var ids = request.UniqueIds ?? [];
        var sources = ids.Select(id => Resolve(doc, record, id)).ToList();
        var members = sources.Select(source =>
        {
            var (fr, row) = source;
            var loops = TakeoffAtlas.Boundaries(fr);
            return new MergeMember(fr.UniqueId, fr.OwnerViewId.Value(), row.Role,
                RoomsRerun.ZoneOf(fr.UniqueId, row.Provenance, zone => IsZone(doc, record, fr.OwnerViewId, zone)),
                Sqft(fr, loops), loops, row.Provenance.Rhvac);
        }).ToList();
        var plan = RoomsMerge.Plan(view.Id.Value(), members);
        var fields = record[plan.Largest.UniqueId]!.Fields;

        var row = new RegionRow(TakeoffRecords.RoleRoomRegion, fields with { Name = request.Name ?? fields.Name },
            RoomsMerge.Provenance(plan, ids, double.MinValue, RoomsRegionRecord.PendingHash));
        foreach (var id in ids) record.Regions.Remove(id);
        var merged = record.BeforeMutation(() =>
            Create(doc, FindOrCreateRegionTypeByName(doc), view, view.GenLevel.ProjectElevation, plan.Outer, plan.Holes), [row])
            ?? throw new InvalidOperationException("merged loops are under 1 sf");
        doc.Delete(sources.Select(source => source.Region.Id).ToList());
        doc.Regenerate();
        var stored = TakeoffAtlas.Boundaries(merged);
        var sqft = Sqft(merged, stored);
        record.Regions.Add(merged.UniqueId, row with { Provenance = row.Provenance with
            { SourceSqft = sqft, GeometryHash = GeometryHash(stored) } });
        record.Save(doc, replacing: request.Replacing);
        return new RoomsMergeResult(merged.Id.Value(), merged.UniqueId, ids, sqft);
    }

    internal static (FilledRegion Region, RegionRow Row) Resolve(Document doc, RoomsRegionRecord record, string uniqueId) =>
        !string.IsNullOrEmpty(uniqueId) && record[uniqueId] is { } row && doc.GetElement(uniqueId) is FilledRegion fr
            ? (fr, row)
            : throw new InvalidOperationException(record.Recovery ?? $"no tracked FilledRegion with UniqueId '{uniqueId}'");

    private static bool IsZone(Document doc, RoomsRegionRecord record, ElementId view, string uniqueId) =>
        record[uniqueId]?.Role == TakeoffRecords.RoleZoningRegion
        && doc.GetElement(uniqueId) is FilledRegion fr && fr.OwnerViewId == view;


    public static string GeometryHash(IEnumerable<IEnumerable<double[]>> loops) =>
        Sha256(string.Join("|", loops.Select(Ring)));

    public static string WallHash(IEnumerable<double[]> kneePieces, List<List<double[]>> loops)
    {
        var box = Box(loops, WallWindowFt);
        return Sha256(string.Join("|", kneePieces
            .Where(piece => Intersects(FlatBox(piece), box))
            .Select(piece => Ring(Pairs(piece)))
            .OrderBy(s => s, StringComparer.Ordinal)));
    }

    private static string Ring(IEnumerable<double[]> loop) =>
        string.Join(";", loop.Select(p => $"{Round(p[0])},{Round(p[1])}"));

    private static string Round(double v) => (Math.Round(v, 6) + 0.0).ToString("F6", CultureInfo.InvariantCulture);

    private static string Sha256(string text)
    {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant();
    }


    private static bool Touched(RegionProvenance provenance, List<List<double[]>> loops) =>
        provenance.GeometryHash is { } stored && stored != GeometryHash(loops);

    internal static bool Locked(RegionProvenance provenance, List<List<double[]>> loops) =>
        Touched(provenance, loops) || provenance.RunId == RunDrawn
        || provenance.Flags.Contains(FlagAuthored) || provenance.Flags.Contains(FlagPerson);

    public static string? ProposedName(RoomResult room, string current) =>
        current.Length == 0 && room.Partition?.Proposal is { Name.Length: > 0 } proposal ? proposal.Name : null;

    public const string RegionTypeName = "PE Rooms";

    private static FilledRegionType FindOrCreateRegionTypeByName(Document doc)
    {
        var types = new FilteredElementCollector(doc).OfClass(typeof(FilledRegionType)).Cast<FilledRegionType>().ToList();
        if (types.FirstOrDefault(t => t.Name == RegionTypeName) is { } existing) return existing;
        var type = (FilledRegionType)types.First().Duplicate(RegionTypeName);
        type.ForegroundPatternId = new FilteredElementCollector(doc).OfClass(typeof(FillPatternElement))
            .Cast<FillPatternElement>()
            .First(fp => fp.GetFillPattern() is { IsSolidFill: true, Target: FillPatternTarget.Drafting }).Id;
        type.ForegroundPatternColor = new Color(200, 225, 255);
        type.BackgroundPatternId = ElementId.InvalidElementId;
        type.IsMasking = false;
        return type;
    }

    private static string RoleOf(string designation) => designation switch
    {
        "room" => TakeoffRecords.RoleRoomRegion,
        "zone" => TakeoffRecords.RoleZoningRegion,
        _ => throw new InvalidOperationException($"role '{designation}' is not room or zone"),
    };

    internal static RegionProvenance AuthorHeldIfEdited(RegionProvenance provenance, RoomFields before, RoomFields after) =>
        before == after || provenance.Flags.Contains(FlagAuthored)
            ? provenance
            : provenance with { Flags = [.. provenance.Flags, FlagAuthored] };

    private static ViewPlan LevelView(Document doc, string uniqueId) =>
        TakeoffAtlas.PlanView(doc, uniqueId) is { GenLevel: not null } view
            ? view
            : throw new RoomsViewMissingException();

    private static Pe.Revit.Partition.RoomProposal LockedProposal(ExistingRegion region, string name) =>
        new(RoomsRerun.LockedPrefix + region.UniqueId, name, "", region.Loops.Select(Flat).ToArray());

    private static double[] Flat(List<double[]> loop) => loop.SelectMany(p => new[] { p[0], p[1] }).ToArray();

    private static List<double[]> Pairs(double[] flat)
    {
        var pts = new List<double[]>(flat.Length / 2);
        for (int i = 0; i + 1 < flat.Length; i += 2) pts.Add([flat[i], flat[i + 1]]);
        return pts;
    }

    private static double[] Interior(List<List<double[]>> loops)
    {
        var c = new ZoneScope { Loops = loops }.ExactGeometry().InteriorPoint.Coordinate;
        return [c.X, c.Y];
    }

    private static double Sqft(FilledRegion fr, List<List<double[]>> loops) =>
        fr.get_Parameter(BuiltInParameter.HOST_AREA_COMPUTED)?.AsDouble()
        ?? new ZoneScope { Loops = loops }.ExactGeometry().Area;

    private static FilledRegion? Create(Document doc, FilledRegionType type, View view, double elevation,
        List<double[]> outer, IEnumerable<List<double[]>> holes) =>
        Kernel.ToLoops(outer, holes, elevation) is { Count: > 0 } loops ? FilledRegion.Create(doc, type.Id, view.Id, loops) : null;

    private static (List<RoomResult> Rooms, List<ResidueResult> Residues) Results(Pe.Revit.Partition.PartitionAnswer answer)
    {
        var rooms = new List<RoomResult>();
        var residues = new List<ResidueResult>();
        foreach (var r in answer.Rooms)
        {
            if (r.Disposition == Pe.Revit.Partition.Disposition.Excluded) continue;
            var id = $"R{r.Index + 1:D2}";
            var holes = (r.Holes ?? []).Select(Pairs).ToList();
            if (r.Disposition == Pe.Revit.Partition.Disposition.Accepted)
                rooms.Add(new RoomResult {
                    Partition = r, Id = id, RawSqft = r.AreaSqft, LabelX = r.LabelX, LabelY = r.LabelY,
                    Polygon = Pairs(r.Loop), Holes = holes,
                });
            else
                residues.Add(new ResidueResult {
                    Partition = r, Id = id, RawSqft = r.AreaSqft, LabelX = r.LabelX, LabelY = r.LabelY,
                    Reason = r.Disposition == Pe.Revit.Partition.Disposition.Void ? ResidueReason.Void : ResidueReason.Held,
                    Polygon = Pairs(r.Loop), Holes = holes,
                });
        }
        return (rooms, residues);
    }

    private readonly record struct Box2(double MinX, double MinY, double MaxX, double MaxY);

    private static Box2 Box(IEnumerable<List<double[]>> loops, double grow)
    {
        var pts = loops.SelectMany(l => l).ToList();
        return new Box2(pts.Min(p => p[0]) - grow, pts.Min(p => p[1]) - grow, pts.Max(p => p[0]) + grow, pts.Max(p => p[1]) + grow);
    }

    private static Box2 FlatBox(double[] flat)
    {
        double minx = double.MaxValue, miny = double.MaxValue, maxx = double.MinValue, maxy = double.MinValue;
        for (int i = 0; i + 1 < flat.Length; i += 2)
        {
            minx = Math.Min(minx, flat[i]); maxx = Math.Max(maxx, flat[i]);
            miny = Math.Min(miny, flat[i + 1]); maxy = Math.Max(maxy, flat[i + 1]);
        }
        return new Box2(minx, miny, maxx, maxy);
    }

    private static bool Intersects(Box2 a, Box2 b) =>
        a.MinX <= b.MaxX && a.MaxX >= b.MinX && a.MinY <= b.MaxY && a.MaxY >= b.MinY;

    private sealed record RoomsFailureDump(double[][] ZoneLoops, IReadOnlyList<Pe.Revit.Partition.RoomProposal> Proposals);
}
