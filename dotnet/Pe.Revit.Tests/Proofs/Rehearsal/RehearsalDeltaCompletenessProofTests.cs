using Autodesk.Revit.DB.Events;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json.Linq;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Operations;
using System.IO;

namespace Pe.Revit.Tests.Rehearsal;

/// <summary>
///     J1 Arm 3 · do change events name everything that changed? A small model holds two instances of one family type
///     (height driven by a type parameter) with a schedule, a wall joined to a floor, and a terminal on a
///     MechanicalSystem. Each mutation is judged three ways (Revit's DocumentChanged, the SDK DocumentTracker, Pe's
///     OperationMonitor) against an independent enumeration of every element's geometry digest and calculated
///     parameter values: missed ids (changed, unnamed) and false positives (named, unchanged). Includes a nested
///     TransactionGroup rolled back inside an outer group, both assimilated and rolled back. Nothing is asserted about
///     completeness: the finding is the table. Evidence: <c>arm-3-delta.json</c>.
/// </summary>
[TestFixture]
public sealed class RehearsalDeltaCompletenessProofTests {
    [Test]
    public void Event_ids_against_independent_enumeration(UIApplication ui) => Probe.Run("3-delta", p => {
        OperationMonitor.Attach(ui.Application);
        using var tracker = new DocumentTracker(ui);
        PlacementFixture? f = null;
        var events = new List<JObject>();
        var observed = new List<DocumentChange>();
        void OnChanged(object? sender, DocumentChangedEventArgs e) => events.Add(new JObject {
            ["transactions"] = new JArray(e.GetTransactionNames()),
            ["operation"] = e.Operation.ToString(),
            ["added"] = new JArray(e.GetAddedElementIds().Select(id => id.Value())),
            ["modified"] = new JArray(e.GetModifiedElementIds().Select(id => id.Value())),
            ["deleted"] = new JArray(e.GetDeletedElementIds().Select(id => id.Value()))
        });
        void OnObserved(TrackedDocument _, DocumentChange change) => observed.Add(change);
        ui.Application.DocumentChanged += OnChanged;
        tracker.Observed += OnObserved;
        try {
            f = p.Phase("model_open", () => new PlacementFixture(ui));
            var doc = f.Doc;
            var (symbol, boxes) = TwoBoxes(ui, f);
            var (wall, floor) = JoinedHost(f);
            var terminal = f.Terminal(x: 30);
            f.Edit(() => {
                var system = MechanicalSystem.Create(doc, Rehearse.First<MechanicalSystemType>(doc,
                    t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id, "PE Rehearsal SA");
                var set = new ConnectorSet();
                set.Insert(f.Port(terminal));
                system.Add(set);
                var port = f.Port(terminal);
                Duct.Create(doc, Rehearse.First<DuctType>(doc, t => t.Shape == ConnectorProfileType.Round).Id, f.Level.Id, port, port.Origin + XYZ.BasisZ * 3);
                var schedule = ViewSchedule.CreateSchedule(doc, Category.GetCategory(doc, BuiltInCategory.OST_GenericModel).Id);
                schedule.Name = "PE Rehearsal Boxes";
                foreach (var field in schedule.Definition.GetSchedulableFields().Where(x => x.GetName(doc) is "Family and Type" or "PeHeight" or "Count"))
                    schedule.Definition.AddField(field);
            });
            var heightParam = symbol.LookupParameter("PeHeight");
            var mutations = new (string Name, Action Run)[] {
                ("1-type-parameter", () => Commit(doc, "type height", () => heightParam.Set(heightParam.AsDouble() + 1))),
                ("2-joined-host-wall", () => Commit(doc, "move joined wall", () => ElementTransformUtils.MoveElement(doc, wall.Id, new XYZ(0, 1, 0)))),
                ("3-terminal-location", () => Commit(doc, "move terminal", () => ElementTransformUtils.MoveElement(doc, terminal.ToElementId(), new XYZ(0.5, 0, 0)))),
                ("4a-nested-rollback-outer-assimilated", () => Nested(doc, boxes, assimilate: true)),
                ("4b-nested-rollback-outer-rolled-back", () => Nested(doc, boxes, assimilate: false))
            };
            var rows = new JArray();
            var elements = 0;
            foreach (var (name, run) in mutations) {
                var before = p.Phase("fingerprint", () => Rehearse.Fingerprints(p, doc));
                elements = before.Count;
                DocumentBasis? basisBefore = null;
                p.Read("basis.before", () => (basisBefore = PeDocumentIdentity.Observe(doc)).Revision);
                events.Clear();
                observed.Clear();
                var mark = OperationMonitor.Mark();
                using var window = OperationMonitor.Watch(idsOf: doc);
                p.Phase("work", run);
                var after = p.Phase("fingerprint", () => Rehearse.Fingerprints(p, doc));
                var changed = before.Keys.Union(after.Keys)
                    .Where(id => !before.TryGetValue(id, out var b) || !after.TryGetValue(id, out var a) || a != b).ToHashSet();
                var revit = events.SelectMany(e => new[] { "added", "modified", "deleted" }.SelectMany(k => e[k]!.Values<long>())).ToHashSet();
                var sdk = observed.SelectMany(c => c.Added.Concat(c.Modified).Concat(c.Deleted)).ToHashSet();
                var monitor = window.Changes.Where(c => c.Ids is not null)
                    .SelectMany(c => c.Ids!.Added.Concat(c.Ids.Modified).Concat(c.Ids.Deleted)).ToHashSet();
                var basisAfter = p.Read("basis.after", () => PeDocumentIdentity.Observe(doc).Revision);
                var interval = basisBefore is null ? null : PeDocumentIdentity.ChangesSince(doc, basisBefore);
                rows.Add(new JObject {
                    ["mutation"] = name,
                    ["independent_changed"] = Ids(changed),
                    ["revit_event"] = Judge(revit, changed),
                    ["document_tracker"] = Judge(sdk, changed),
                    ["operation_monitor"] = Judge(monitor, changed),
                    ["events"] = new JArray(events.Select(e => e.DeepClone())),
                    ["monitor_changes"] = new JArray(window.Changes.Select(c => new JObject {
                        ["transactions"] = new JArray(c.Transactions), ["added"] = c.Added, ["modified"] = c.Modified, ["deleted"] = c.Deleted,
                        ["contained"] = c.Contained, ["rolled_back"] = c.RolledBack
                    })),
                    ["monitor_mark"] = mark,
                    ["revision_before"] = basisBefore?.Revision,
                    ["revision_after"] = basisAfter,
                    ["revision_delta"] = basisBefore is not null && basisAfter.Type == JTokenType.Integer ? basisAfter.Value<long>() - basisBefore.Revision : null,
                    ["interval_complete"] = interval?.Complete,
                    ["interval_changes"] = interval?.Changes.Count,
                    ["opaque"] = interval is null ? null : Opaque(interval),
                    ["sdk_changes"] = new JArray(observed.Select(c => new JObject {
                        ["kind"] = c.Kind.ToString(), ["complete"] = c.Complete, ["ids"] = c.Added.Count + c.Modified.Count + c.Deleted.Count
                    }))
                });
            }
            p.Body["mutations"] = rows;
            p.Body["fixture"] = new JObject {
                ["symbol"] = symbol.Id.Value(), ["instances"] = Ids(boxes.Select(b => b.Id.Value()).ToHashSet()),
                ["wall"] = wall.Id.Value(), ["floor"] = floor.Id.Value(), ["terminal"] = terminal,
                ["joined"] = JoinGeometryUtils.AreElementsJoined(doc, wall, floor)
            };
            p.Body["counters"] = new JObject { ["elements"] = elements, ["mutations"] = rows.Count };
        } finally {
            ui.Application.DocumentChanged -= OnChanged;
            tracker.Observed -= OnObserved;
            Rehearse.Cleanup(("close fixture", () => f?.Dispose()), Rehearse.Delete(f?.DirectoryPath ?? ""));
        }
    });

    private static JArray Ids(HashSet<long> ids) => new(ids.OrderBy(x => x));

    private static JObject Judge(HashSet<long> named, HashSet<long> changed) => new() {
        ["named"] = Ids(named),
        ["missed_ids"] = Ids(changed.Except(named).ToHashSet()),
        ["false_positive_ids"] = Ids(named.Except(changed).ToHashSet())
    };

    /// <summary>The SDK opacity law (DocumentIntervalPolicy): incomplete, a non-Edit/Saved change, or a 0-id Edit
    /// (what a TransactionGroup rollback looks like) makes the interval opaque for reuse.</summary>
    private static bool Opaque(DocumentInterval interval) => !interval.Complete || interval.Changes.Any(c =>
        c.Kind is not (DocumentChangeKind.Edit or DocumentChangeKind.Saved) || !c.Complete
        || (c.Kind == DocumentChangeKind.Edit && c.Added.Count + c.Modified.Count + c.Deleted.Count == 0));

    private static void Commit(Document doc, string name, Action work) {
        using var tx = new Transaction(doc, "PE rehearsal " + name);
        Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
        work();
        Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
    }

    /// <summary>Outer group: box 1 moves (kept); inner group: box 2 moves, then the inner group rolls back and says
    /// so to OperationMonitor the way a script's own nested group would. The outer group then assimilates or rolls back.</summary>
    private static void Nested(Document doc, IReadOnlyList<FamilyInstance> boxes, bool assimilate) {
        using var outer = new TransactionGroup(doc, "PE rehearsal outer");
        Assert.That(outer.Start(), Is.EqualTo(TransactionStatus.Started));
        var outerMark = OperationMonitor.Mark();
        Commit(doc, "outer move", () => ElementTransformUtils.MoveElement(doc, boxes[0].Id, new XYZ(1, 0, 0)));
        using (var inner = new TransactionGroup(doc, "PE rehearsal inner")) {
            Assert.That(inner.Start(), Is.EqualTo(TransactionStatus.Started));
            var innerMark = OperationMonitor.Mark();
            Commit(doc, "inner move", () => ElementTransformUtils.MoveElement(doc, boxes[1].Id, new XYZ(1, 0, 0)));
            Assert.That(inner.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
            OperationMonitor.RolledBack(doc, innerMark);
        }
        if (assimilate) {
            Assert.That(outer.Assimilate(), Is.EqualTo(TransactionStatus.Committed));
        } else {
            Assert.That(outer.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));
            OperationMonitor.RolledBack(doc, outerMark);
        }
    }

    /// <summary>A generic-model box family whose height is the type parameter PeHeight (extrusion end), two instances.</summary>
    private static (FamilySymbol Symbol, IReadOnlyList<FamilyInstance> Instances) TwoBoxes(UIApplication ui, PlacementFixture f) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(ui.Application, BuiltInCategory.OST_GenericModel, "RehearsalBox");
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Rehearsal box")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                var manager = family.FamilyManager;
                if (manager.CurrentType is null) manager.NewType("Box");
                var height = manager.AddParameter("PeHeight", GroupTypeId.Geometry, SpecTypeId.Length, false);
                manager.Set(height, 1.0);
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(0, 0, 0), new(1, 0, 0), new(1, 1, 0), new(0, 1, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, 1);
                manager.AssociateElementParameterToFamilyParameter(box.get_Parameter(BuiltInParameter.EXTRUSION_END_PARAM), height);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(f.Doc, new DefaultFamilyLoadOptions());
        } finally {
            family.Close(false);
        }
        var symbol = (FamilySymbol)f.Doc.GetElement(loaded.GetFamilySymbolIds().First());
        var instances = new List<FamilyInstance>();
        f.Edit(() => {
            if (!symbol.IsActive) symbol.Activate();
            instances.Add(f.Doc.Create.NewFamilyInstance(new XYZ(-20, 0, 0), symbol, f.Level, StructuralType.NonStructural));
            instances.Add(f.Doc.Create.NewFamilyInstance(new XYZ(-20, 5, 0), symbol, f.Level, StructuralType.NonStructural));
        });
        return (symbol, instances);
    }

    /// <summary>A basic wall crossing a 20 ft square floor, joined.</summary>
    private static (Wall Wall, Floor Floor) JoinedHost(PlacementFixture f) {
        Wall? wall = null;
        Floor? floor = null;
        f.Edit(() => {
            var doc = f.Doc;
            var z = f.Level.Elevation;
            XYZ[] corners = [new(40, -10, z), new(60, -10, z), new(60, 10, z), new(40, 10, z)];
            var loop = new CurveLoop();
            for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
            floor = Floor.Create(doc, [loop], Rehearse.First<FloorType>(doc, t => !t.IsFoundationSlab).Id, f.Level.Id);
            wall = Wall.Create(doc, Line.CreateBound(new XYZ(50, -15, z), new XYZ(50, 15, z)),
                Rehearse.First<WallType>(doc, t => t.Kind == WallKind.Basic).Id, f.Level.Id, 10, 0, false, false);
            doc.Regenerate();
            if (!JoinGeometryUtils.AreElementsJoined(doc, wall, floor)) JoinGeometryUtils.JoinGeometry(doc, wall, floor);
        });
        return (wall!, floor!);
    }
}
