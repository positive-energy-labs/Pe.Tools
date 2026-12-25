"""Which elements of a shared model do our family reads leave borrowed? Old code against the temporary-placement guard.

    python tools/drives/family-reads-borrow.py            on a build without the guard: fail unless each read that places leaves something borrowed
    python tools/drives/family-reads-borrow.py --fixed    on a build with it: fail if one of them does

The central, its one local and the one family in it are made in this run from Revit's own templates. In the local, each read runs from
nothing borrowed; then every element's checkout status is counted and the ownership is given back. The first row is not one of our
reads: it activates the family's type and places an instance, then rolls back. If that leaves nothing borrowed, this drive cannot see
the fault and fails. Two reads reach the placement only when asked in a certain way: field-options for shared-parameter-names, which
answers early without a parameter cache, so one is written into the run's home; and families.plan with a condition in its selection.
The plan by name places nothing: what it leaves borrowed comes from opening the family, and does not count against the others.
Every answer must hold the family, so a read that was refused cannot pass. The family has a parameter of its type, which any read of it
finds, and one of its instances, which field-options can only name when an instance was placed.
"""
import json, sys; sys.path.insert(0, "tools")
from collections import Counter

import acceptance
from drive import Drive, reason

FIXED = "--fixed" in sys.argv
FAMILY = "Drive box"
MAKE = """using Autodesk.Revit.DB;
var application = app.Application;
var template = Directory.EnumerateFiles(application.FamilyTemplatePath, "*Generic Model.rft", SearchOption.AllDirectories)
    .OrderBy(file => Path.GetFileName(file).Length).First();
var family = application.NewFamilyDocument(template);
using (var edit = new Transaction(family, "Box")) {
    edit.Start();
    var loop = new CurveArray();
    var corners = new[] { new XYZ(0, 0, 0), new XYZ(1, 0, 0), new XYZ(1, 1, 0), new XYZ(0, 1, 0) };
    for (var at = 0; at < 4; at++) loop.Append(Line.CreateBound(corners[at], corners[(at + 1) % 4]));
    var profile = new CurveArrArray();
    profile.Append(loop);
    family.FamilyCreate.NewExtrusion(true, profile, SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero)), 1);
    if (family.FamilyManager.Types.Size == 0) family.FamilyManager.NewType("One");
    family.FamilyManager.AddParameter("Drive of type", GroupTypeId.Data, SpecTypeId.Length, false);
    family.FamilyManager.AddParameter("Drive of instance", GroupTypeId.Data, SpecTypeId.Length, true);
    edit.Commit();
}
family.SaveAs(Arg<string>("family"));
family.Close(false);
var seed = application.NewProjectDocument(application.DefaultProjectTemplate);
bool loaded;
using (var edit = new Transaction(seed, "Load the box")) { edit.Start(); loaded = seed.LoadFamily(Arg<string>("family")); edit.Commit(); }
seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
var save = new SaveAsOptions();
save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
seed.SaveAs(Arg<string>("central"), save);
seed.Close(false);
WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")),
    ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));
Result(new { loaded });
"""
CACHE = """using Newtonsoft.Json.Linq;
using Pe.Shared.StorageRuntime;
using Pe.Shared.StorageRuntime.Json;
var cache = StorageClient.Default.Global().State().Json<JObject>("parameters-service-cache", StoredPolicy.Discard, "APS parameter cache");
var path = ((JsonReader<object>)cache).FilePath;
var inside = Path.GetFullPath(path).StartsWith(Path.GetFullPath(Arg<string>("home")), StringComparison.OrdinalIgnoreCase);
if (inside) {
    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
    File.WriteAllText(path, new JObject { ["results"] = new JArray(new[] { "Drive of type", "Drive of instance", "Drive of nothing" }
        .Select(name => new JObject { ["id"] = name, ["name"] = name })) }.ToString());
}
Result(new { path, inside });
"""
OWNED = """using Autodesk.Revit.DB;
var all = new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements()
    .Concat(new FilteredElementCollector(doc).WhereElementIsElementType().ToElements()).ToList();
var owned = all.Where(e => WorksharingUtils.GetCheckoutStatus(doc, e.Id) == CheckoutStatus.OwnedByCurrentUser)
    .Select(e => new { id = e.Id.Value, kind = e.GetType().Name, name = e.Name }).ToArray();
Result(new { count = all.Count, modified = doc.IsModified, owned });
"""
GIVE_BACK = """using Autodesk.Revit.DB;
WorksharingUtils.RelinquishOwnership(doc, new RelinquishOptions(true), new TransactWithCentralOptions());
Result(true);
"""
PLACE = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;
var family = new FilteredElementCollector(doc).OfClass(typeof(Family)).Cast<Family>().Single(f => f.Name == Arg<string>("family"));
var symbol = (FamilySymbol)doc.GetElement(family.GetFamilySymbolIds().First());
using var edit = new Transaction(doc, "Place and roll back");
edit.Start();
var active = symbol.IsActive;
if (!active) symbol.Activate();
var placed = doc.Create.NewFamilyInstance(XYZ.Zero, symbol, StructuralType.NonStructural) is not null;
edit.RollBack();
Result(new { placed, active });
"""

with Drive("family-reads-borrow") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    folder = d.root / "docs" / f"{d.tag}borrow"
    folder.mkdir()
    central, copy, family = folder / "borrow.rvt", folder / "borrow-local.rvt", folder / f"{FAMILY}.rfa"
    made = d.script("make a central with one family, and a local of it", MAKE, d.document(), input={
        "central": str(central), "local": str(copy), "family": str(family)})
    d.check("the family is in it", made["loaded"], made)
    cache = d.script("a parameter cache in the run's home", CACHE, d.document(), input={"home": str(acceptance.load(d.run)["home"])})
    d.check("the cache belongs to this run", cache["inside"], cache)
    opened = d.open_model("open the local", copy)["document"]
    d.check("it belongs to this run's central", acceptance.same_path(opened.get("centralPath"), str(central)), opened)
    doc = d.document(copy.name)

    def spec(**select):
        names = {"Equaling": [FAMILY], "Containing": [], "StartingWith": []}
        return json.dumps({"select": {"includeNames": names, **select}, "patch": {}})

    reads = {
        "revit.matrix.loaded-families": ("revit.matrix.loaded-families", {"filter": {"familyNames": [FAMILY]}, "includeTempPlacement": True}),
        "revit.catalog.field-options": ("revit.catalog.field-options", {"key": "shared-parameter-names", "context": {"SelectedFamilyNames": FAMILY}}),
        "families.plan by condition": ("families.plan", {"specJson": spec(includeByCondition={"FieldName": "Drive of type", "FilterType": 0})}),
        "families.plan by name": ("families.plan", {"specJson": spec(), "familyNames": [FAMILY]}),
    }

    def handled(key, body):
        """Whether the answer shows that the read got as far as our family."""
        if key == "revit.catalog.field-options":
            named = {item["value"] for item in body["items"]}
            print(f"  field-options named {sorted(named)}: an instance was {'' if 'Drive of instance' in named else 'NOT '}placed", flush=True)
            return "Drive of type" in named and "Drive of nothing" not in named
        return FAMILY in json.dumps(body["families"]) and "FamilyEditRefused" not in json.dumps(body)

    rows = {}
    for name in ("place and roll back", *reads):
        d.script(f"{name}: give everything back", GIVE_BACK, doc)
        before = d.script(f"{name}: owned before", OWNED, doc)
        d.check(f"{name}: nothing is borrowed before", before["count"] and not before["owned"], before)
        if name in reads:
            key, request = reads[name]
            with d.step(name) as row:
                answer = d.request("POST", "/call", {"key": key, "request": request}, doc=doc, limit=600)
                row["evidence"] = str(d.keep(name, {"key": key, "request": request, **answer}))
            d.check(f"{name}: the answer holds the family", answer["status"] == 200 and handled(key, answer["body"]),
                    answer["body"] if answer["status"] == 200 else f"HTTP {answer['status']}: {reason(answer['body'])}")
            said = "answered with the family"
        else:
            placed = d.script(name, PLACE, doc, input={"family": FAMILY})
            d.check("the family can be placed", placed["placed"], placed)
            said = f"type {'already active' if placed['active'] else 'activated first'}"
        after = d.script(f"{name}: owned after", OWNED, doc)
        rows[name] = after["owned"]
        print(f"  BORROWED {name}: {len(after['owned'])} of {after['count']} elements "
              f"{dict(Counter(row['kind'] for row in after['owned']))}; {said}", flush=True)
    d.keep("borrowed", rows, numbered=False)
    d.check("this drive can see a borrowed element", rows["place and roll back"], rows)
    ids = lambda name: {owned["id"] for owned in rows[name]}
    left = {name: sorted(ids(name) - ids("families.plan by name")) for name in reads if name != "families.plan by name"}
    if FIXED:
        d.check("no read leaves more borrowed than opening the family does", not any(left.values()), left)
    else:
        d.check("each read that places leaves something borrowed on this build", all(left.values()), left)
