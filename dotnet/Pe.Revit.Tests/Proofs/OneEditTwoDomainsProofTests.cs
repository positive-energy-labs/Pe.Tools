using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json;
using Pe.Revit.DocumentData.Families.Extraction;
using Pe.Revit.DocumentData.Families.Loaded.Collectors;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Revit.Global.Services.Host;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     J3: one SDK edit, two domain explanations. Space and Families read the same SDK history from the same basis and
///     must cite the same <see cref="DocumentChangeSpan" /> for it.
/// </summary>
public sealed class OneEditTwoDomainsProofTests {
    private static readonly RouteRequest Request = new(
        Corridor: [1000, 1000, 0.5, 1040, 1030, 14.5],
        From: new RoutePort([1004, 1015, 7], [1, 0, 0], 1),
        To: new RoutePort([1036, 1015, 7], [-1, 0, 0], 1),
        WidthFt: 1, HeightFt: 1, ClearanceFt: 0.25, CellFt: 0.5, MaxOptions: 1);

    [Test]
    public void OneEditNamesTheEntrantAndTheCountChangeFromOneSpan(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var symbol = LoadSolidFamily(uiApplication.Application, doc, "J3 entrant");
            var filter = new LoadedFamiliesFilter { FamilyNames = [symbol.Family.Name] };
            double[][] straight = [Request.From.Point, Request.To.Point];

            // Both domains read at one basis, and neither read moves it.
            var basis = PeDocumentIdentity.Observe(doc);
            var authored = LoadedFamiliesReadTests.ReadAuthored(doc, filter);
            var reading = LoadedFamiliesReadTests.Matrix(doc, filter, authored);
            var empty = Routing.Route(doc, Request);
            Assert.That(PeDocumentIdentity.Observe(doc), Is.EqualTo(basis), "Reading families or routing must not move the basis.");
            Assert.That(empty.Certified.Single().Polyline, Is.EqualTo(straight));

            // 1. Place a family instance inside the empty route.
            FamilyInstance entrant = null!;
            Edit(doc, "J3 entrant", () => entrant = doc.Create.NewFamilyInstance(new XYZ(1019, 1013, 5), symbol, StructuralType.NonStructural));
            var afterEntrant = PeDocumentIdentity.Observe(doc).ToWire();
            var withdrawn = Routing.Route(doc, Request with { CheckPolyline = straight });
            var counts = FamiliesRelevance.Check(doc, basis);
            var ductsAfterEntrant = DuctsRelevance.Check(doc, basis);
            var rebase = withdrawn.Evidence.Rebase;
            Assert.Multiple(() => {
                Assert.That(withdrawn.Certified, Is.Empty, "The entrant must withdraw the straight route.");
                Assert.That(withdrawn.Advisory.Single().Verdict, Is.EqualTo(RouteVerdict.Blocked));
                Assert.That(withdrawn.Advisory.Single().Obstacle?.SubjectUniqueId, Is.EqualTo(entrant.UniqueId));
                Assert.That(rebase?.Kind, Is.EqualTo(RegionRebaseKind.Entrant));
                Assert.That(rebase?.Entrants.Select(e => e.UniqueId), Does.Contain(entrant.UniqueId));
                Assert.That(counts.Verdict, Is.EqualTo(FamiliesRelevanceVerdict.Counts), counts.Reason);
                Assert.That(counts.FamilyIds, Is.Empty);
                Assert.That(counts.Span, Is.EqualTo(new DocumentChangeSpan(basis.ToWire(), afterEntrant)));
                Assert.That(rebase?.Spans.Single().Span, Is.EqualTo(counts.Span), "Space and Families must cite one span.");
                Assert.That(ductsAfterEntrant.Verdict, Is.EqualTo(DocumentChangeVerdict.Unaffected),
                    "A non-MEP GenericModel entrant invalidates the route without invalidating Ducts.");
                Assert.That(ductsAfterEntrant.Span, Is.EqualTo(counts.Span), "Ducts must cite the exact same span.");
            });
            // Counts keeps every authored record: the records extracted before the edit (what the shadow still serves)
            // recount to a fresh read. The prior reading's own records are Matrix output, never authored input (mk-j3-1).
            var recounted = LoadedFamiliesReadTests.Matrix(doc, filter, authored);
            var fresh = LoadedFamiliesReadTests.FreshRead(doc, filter);
            Assert.That(Json(recounted), Is.EqualTo(Json(fresh)), "Counts over the prior authored records must equal a fresh read.");
            Assert.That(fresh.Families.Single().PlacedInstanceCount, Is.EqualTo(reading.Families.Single().PlacedInstanceCount + 1));

            // 2. An edit outside Reach that no family reads: Space reuses its region, Families is unaffected.
            var settled = PeDocumentIdentity.Observe(doc);
            Edit(doc, "J3 unrelated", () => Box(doc, 2000, 2000, 0));
            var afterUnrelated = PeDocumentIdentity.Observe(doc).ToWire();
            var reused = Routing.Route(doc, Request);
            var unaffected = FamiliesRelevance.Check(doc, settled);
            Assert.Multiple(() => {
                Assert.That(reused.Evidence.Reused, Is.True, "An edit outside Reach must reuse the searched region.");
                Assert.That(reused.Evidence.GeometryCost!.PlannedCount, Is.Zero);
                Assert.That(reused.Evidence.GeometryCost.NewlyTessellatedCount, Is.Zero);
                Assert.That(reused.Evidence.Rebase?.Kind, Is.EqualTo(RegionRebaseKind.OutsideReach));
                Assert.That(unaffected.Verdict, Is.EqualTo(FamiliesRelevanceVerdict.Unaffected), unaffected.Reason);
                Assert.That(unaffected.Span, Is.EqualTo(new DocumentChangeSpan(settled.ToWire(), afterUnrelated)));
                Assert.That(reused.Evidence.Rebase?.Spans.Single().Span, Is.EqualTo(unaffected.Span), "Space and Families must cite one span.");
                Assert.That(Json(LoadedFamiliesReadTests.FreshRead(doc, filter)), Is.EqualTo(Json(fresh)), "Unaffected must equal a fresh read.");
            });
        } finally { doc.Close(false); }
    }

    /// <summary>
    ///     Backlog mk-w2-2: a deleted FamilySymbol id never matches the shadow's family-keyed records. Whether the shadow
    ///     then serves a stale type list depends on Revit also listing the Family as Modified; this drive decides it.
    /// </summary>
    [Test]
    public void DeletingATypeLeavesNoStaleShadowRecord(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        tracker.Observed += (tracked, change) => DocumentCacheMaintenance.Observe(tracked, change, false);
        var application = uiApplication.Application;
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(application);
        try {
            var output = RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory(nameof(OneEditTwoDomainsProofTests));
            var family = LoadedFamiliesReadTests.LoadBox(application, doc, output, "J3 typed");
            var witness = LoadedFamiliesReadTests.LoadBox(application, doc, output, "J3 witness");
            FamilySymbol spare = null!;
            Edit(doc, "J3 spare type", () =>
                spare = (FamilySymbol)((FamilySymbol)doc.GetElement(family.GetFamilySymbolIds().First())).Duplicate("J3 spare"));
            var filter = new LoadedFamiliesFilter { FamilyNames = [family.Name, witness.Name] };
            Assert.That(Progressive(doc, filter).Families.Single(f => f.FamilyId == family.Id.Value()).TypeNames, Does.Contain("J3 spare"));
            Assert.That(DocShadow.For(doc).CachedFamilyCount, Is.EqualTo(2), "The progressive read seeds the shadow.");

            var beforeDelete = PeDocumentIdentity.Observe(doc);
            Edit(doc, "J3 delete type", () => doc.Delete(spare.Id));
            var interval = PeDocumentIdentity.ChangesSince(doc, beforeDelete);
            TestContext.Out.WriteLine($"mk-w2-2: Revit listed the Family as Modified: " +
                $"{interval.Changes.Any(c => c.Modified.Contains(family.Id.Value()))}; Check: {FamiliesRelevance.Check(doc, beforeDelete).Verdict}");
            Assert.That(DocShadow.For(doc).TryGet(witness.Id.Value(), out _), Is.True,
                "The shadow applied the delete instead of clearing; an untouched family survives.");

            var progressive = Progressive(doc, filter);
            var fresh = LoadedFamiliesReadTests.FreshRead(doc, filter);
            Assert.That(progressive.Families.Single(f => f.FamilyId == family.Id.Value()).TypeNames,
                Is.EqualTo(fresh.Families.Single(f => f.FamilyId == family.Id.Value()).TypeNames), "The shadow served a stale type list.");
            Assert.That(Json(progressive), Is.EqualTo(Json(fresh)));
        } finally { RevitFamilyFixtureHarness.CloseDocument(doc); }
    }

    /// <summary>The host's progressive read in process: Prepare, Extract and the final Matrix all over the in-session shadow.</summary>
    private static LoadedFamiliesMatrixData Progressive(Document doc, LoadedFamiliesFilter filter) {
        var shadow = DocShadow.For(doc);
        var records = doc.PrepareFamilyRead(filter, shadow).Source!.Families
            .Select(f => doc.ReadLoadedFamilySnapshot(f.FamilyId, shadow).AuthoredSnapshots!.Single()).ToList();
        return LoadedFamiliesMatrixCollector.Collect(doc, filter, budget: new RevitDataOutputBudget { MaxEntries = 100, MaxSamplesPerEntry = 1000 },
            includeTempPlacement: false, snapshotCache: doc.WithFamilySnapshots(records, shadow));
    }

    private static FamilySymbol LoadSolidFamily(Application application, Document doc, string name) {
        var familyDoc = RevitFamilyFixtureHarness.CreateFamilyDocument(application, BuiltInCategory.OST_GenericModel, name);
        try {
            Edit(familyDoc, "solid", () => {
                using var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                var profile = new CurveArray();
                XYZ[] corners = [XYZ.Zero, new(2, 0, 0), new(2, 4, 0), new(0, 4, 0)];
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var profiles = new CurveArrArray();
                profiles.Append(profile);
                _ = familyDoc.FamilyCreate.NewExtrusion(true, profiles, SketchPlane.Create(familyDoc, plane), 4);
            });
            var family = familyDoc.LoadFamily(doc);
            var symbol = (FamilySymbol)doc.GetElement(family.GetFamilySymbolIds().First());
            Edit(doc, "activate", () => { symbol.Activate(); doc.Regenerate(); });
            return symbol;
        } finally { familyDoc.Close(false); }
    }

    private static void Box(Document doc, double x, double y, double z) {
        using var loop = new CurveLoop();
        XYZ[] points = [new(x, y, z), new(x + 1, y, z), new(x + 1, y + 1, z), new(x, y + 1, z)];
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var body = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
        DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel)).SetShape([body]);
    }

    private static void Edit(Document doc, string name, Action act) {
        using var transaction = new Transaction(doc, name);
        _ = transaction.Start();
        act();
        _ = transaction.Commit();
    }

    private static string Json(object? value) => JsonConvert.SerializeObject(value);
}
