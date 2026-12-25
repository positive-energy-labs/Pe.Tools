"""Journey J1, the split: an ignored open end is flagged when its duct is split, and moves to the new half only when a person says so.

    python tools/drives/duct-split.py <model alias> --keep

Revit keeps the split duct's end 1 and gives end 0 to the new duct, so both are driven: end 0, where a move must be offered, and end 1,
where the ruling is still on the right duct and only its length is flagged. Each end is opened by deleting one fitting, in the copy. The project folder is made inside the run. A second Host then reads the same rulings.
Look at ev/duct-split-move-needs-review.png and ev/duct-split-stay-needs-review.png.
"""
import json, sys, uuid; sys.path.insert(0, "tools")
from urllib.parse import quote

from drive import Drive, Failed, reason

PLAIN = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
List<Connector> Ends(Duct duct) => duct.ConnectorManager.Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End).OrderBy(c => c.Id).ToList();
bool Plain(Duct duct) => Ends(duct) is { Count: 2 } ends && ends[0].Id == 0 && ends[1].Id == 1
    && duct.ConnectorManager.Connectors.Size == 2 && ends[0].Origin.DistanceTo(ends[1].Origin) > 6;
var ducts = new FilteredElementCollector(doc).OfClass(typeof(Duct)).Cast<Duct>().Where(Plain).OrderBy(d => d.Id.Value).ToList();
"""
OPEN = PLAIN + """
var end = Arg<int>("end");
Element Fitting(Duct duct) => Ends(duct)[end].AllRefs.Cast<Connector>().Select(c => c.Owner)
    .FirstOrDefault(o => o.Id != duct.Id && o.Category?.BuiltInCategory == BuiltInCategory.OST_DuctFitting);
var skip = Arg<int>("skip");
var duct = ducts.Where(d => d.UniqueId != Arg<string>("not") && Fitting(d) is not null && Ends(d)[1 - end].IsConnected).Skip(skip).FirstOrDefault();
if (duct is not null) Transact("Open one duct end", () => { doc.Delete(Fitting(duct).Id); });
Result(duct is null ? null : new { uniqueId = duct.UniqueId, system = duct.MEPSystem?.Name });
"""
SPLIT = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var duct = (Duct)doc.GetElement(Arg<string>("uniqueId"));
XYZ At(Duct of, int end) => of.ConnectorManager.Connectors.Cast<Connector>().Single(c => c.ConnectorType == ConnectorType.End && c.Id == end).Origin;
var (start, stop) = (At(duct, 0), At(duct, 1));
ElementId made = null;
Transact("Split one duct", () => { made = MechanicalUtils.BreakCurve(doc, duct.Id, start + (stop - start) * 0.4); });
var other = (Duct)doc.GetElement(made);
Result(new { made = made.Value, uniqueId = other.UniqueId, keptEnd0 = At(duct, 0).IsAlmostEqualTo(start), keptEnd1 = At(duct, 1).IsAlmostEqualTo(stop),
    madeHasEnd0 = At(other, 0).IsAlmostEqualTo(start) });
"""

with Drive("duct-split") as d:
    alias = next(arg for arg in sys.argv[1:] if not arg.startswith("--"))
    d.setup("--web", "--model", f"{alias}=A.rvt")
    shared, project = d.root / "shared", f"Projects/{d.tag}house"  # a warm rerun must not see the last one's decisions
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, env=firm, limit=1200)
    doc = d.document()
    target, route, at = doc["key"], "/pe/route-state/duct-systems", f"?target={quote(doc['key'], safe='')}"
    d.act("choose the project folder", "project.home.set", {"path": project}, doc)

    def priced(name, system):
        body = {"read": "ducts.pricing", "args": {"target": target, "system": [system]}}

        def ask():
            answer = d.request("POST", "/pe/reads/value", body, limit=900)
            d.keep(name, {"request": body, **answer})
            if answer["status"] == 409 and "read.refresh-needed" in json.dumps(answer["body"]):  # an input changed while it was read
                return None
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])[:400]}")
            return answer["body"]
        return d.until(name, ask, 900)["value"]

    def ignored(name, system):
        return set(priced(name, system)["survey"]["effective"]["assumptions"])

    def has_issue(duct, end):
        return duct["system"] and any(issue["id"] == f"open-end:{duct['uniqueId']}:{end}"
                                      for issue in priced(f"issues of {duct['system']}", duct["system"])["network"]["issues"])

    def journey(step, duct, end):
        """Ignore the open end, split its duct in Revit, and let the page settle the ruling. Returns the ruling keys and the split."""
        finding = f"open-end:{duct['uniqueId']}:{end}"
        plan = lambda made: d.keep("duct-split", {"system": duct["system"], "made": made}, numbered=False)
        page = lambda part: d.command(f"page {part} ({step})", "node", "--import", "jiti/register", "tests/e2e/duct-split.ts",
                                      d.origin, target, d.evidence, part, limit=900, cwd="ts")
        plan(None)
        d.http(f"ignore end {end}", "POST", f"{route}/apply{at}", {
            "expectedRevision": d.http("Ducts revision", "GET", route + at)["revision"], "press": str(uuid.uuid4()), "label": "Ignore an open end",
            "patches": [{"path": ["assumptions", finding, "edit"], "value": {"value": {"kind": "verdict", "verdict": "ignore"}}}]})
        page("record")
        d.check(f"end {end} is ignored", finding in (now := ignored("ignored before the split", duct["system"])), sorted(now))
        split = d.script(f"split the duct ruled at end {end}", SPLIT, doc, input={"uniqueId": duct["uniqueId"]})
        d.check("Revit split it as captured: end 1 stays, end 0 goes to the new duct", split["keptEnd1"] and split["madeHasEnd0"] and not split["keptEnd0"], split)
        plan(split["made"])
        moved = f"open-end:{split['uniqueId']}:0"
        d.check("the split alone moved no ruling", moved not in (now := ignored("ignored after the split", duct["system"])), sorted(now))
        page(step)
        return finding, moved

    def open_end(end, other=""):
        """A duct whose one end the drive opened, and which Ducts reports as open."""
        for skip in range(5):
            duct = d.script(f"open an end {end}, try {skip + 1}", OPEN, doc, input={"skip": skip, "end": end, "not": other})
            if duct and has_issue(duct, end):
                break
        else:
            duct = None
        d.check(f"a duct has an open end {end}", duct, duct)
        return duct

    opened = open_end(0)
    old, new = journey("move", opened, 0)
    now = ignored("ignored after the move", opened["system"])
    d.check("the ruling is on the new duct only", new in now and old not in now, sorted(now))

    free = open_end(1, opened["uniqueId"])
    kept, other = journey("stay", free, 1)
    now = ignored("ignored after keeping", free["system"])
    d.check("the ruling stayed on its duct", kept in now and other not in now, sorted(now))

    home = d.read("the model's decision set", "project.home.get", doc=doc)
    place = {"folder": project, "set": home["set"]}
    mine = d.act("this Host reads the rulings", "decisions.read", place)["result"]
    b = d.peer("b", "--host-only")
    b.command("restart the second Host on the same firm folder", "python", "tools/acceptance.py", "host", b.run, env=firm, limit=1200)
    theirs = b.act("the second Host reads the rulings", "decisions.read", place)["result"]
    said = json.dumps(theirs)
    d.check("the second Host has the same rulings, moved and kept", theirs == mine and all(
        duct.split(":")[1] in said for duct in (old, new, kept)) and "Moved to" in said, theirs)
