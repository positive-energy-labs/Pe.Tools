"""Size one pipe in the Hydronic Pod on a real model: choose, record, apply, read the diameter back from Revit, undo it, then change
what the recorded choice was based on and see the Pod ask for a review. The Pod half of journey J1.

    python tools/drives/hydronic.py <alias or path of a model with pipes connected in a piping system>

The model is a copy, bound to a project folder made inside the run, so nothing reaches a real project's folder. The pipe's flow is
changed by deleting one piece of equipment of its system, in the copy, and letting Revit work the flow out again.
Look at ev/hydronic-chosen.png (one pipe one size up, the grid lists the same pipes), ev/hydronic-applied.png
("Applied to the model: 1 diameter." and the new size under "In model mm") and ev/hydronic-flagged.png ("Needs review: Flow was").
"""
import json, sys; sys.path.insert(0, "tools")

from drive import Drive

DIAMETER = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).AsDouble() * 304.8);'
UNLOAD = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
var id = Arg<string>("pipe");
double? Flow() => (doc.GetElement(id) as Pipe)?.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM)?.AsDouble() * 28.316846592;
var before = Flow();
var system = (PipingSystem)((Pipe)doc.GetElement(id)).MEPSystem;
string gone = null;
double? after = null;
foreach (var load in system.Elements.Cast<Element>().Select(e => e.Id).ToList()) {
    using var change = new Transaction(doc, "Take one load off the system");
    change.Start();
    doc.Delete(load);
    doc.Regenerate();
    after = Flow();
    if (after > 0 && Math.Abs(after.Value - before!.Value) > 0.05) { change.Commit(); gone = load.ToString(); break; }
    change.RollBack();
}
Result(new { before, after, gone });
"""

with Drive("hydronic") as d:
    d.setup("--web", "--model", f"{sys.argv[1]}=hydronic-copy.rvt")
    shared, project = d.root / "shared", f"Projects/{d.tag}plant"  # a warm rerun must not see the last one's decisions
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run,
              env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}, limit=1200)
    doc = d.document()
    d.act("bind the copy to the run's project folder", "project.home.set", {"path": project}, doc)

    def page(step):
        d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/hydronic.ts",
                  d.origin, doc["key"], d.evidence, step, limit=1200, cwd="ts")

    page("record-and-apply")
    pipe = json.loads((d.evidence / "hydronic-pipe.json").read_text(encoding="utf-8"))
    applied = d.script("diameter after apply", DIAMETER, doc, input={"pipe": pipe["element"]})
    d.check("Revit holds the chosen diameter", abs(applied - pipe["next"]) < 0.11, {"pipe": pipe, "revit": applied})
    page("undo")
    d.until("one Revit undo takes the diameter back", lambda: abs(
        d.script("diameter after undo", DIAMETER, doc, input={"pipe": pipe["element"]}) - pipe["now"]) < 0.11)
    page("unflagged")
    changed = d.script("take one load off the pipe's system", UNLOAD, doc, input={"pipe": pipe["element"]})
    d.check("Revit gives the pipe another flow", changed["gone"], changed)
    page("flagged")
