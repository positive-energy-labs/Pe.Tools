"""Size one pipe in the Hydronic Pod on a real model: choose, apply, read the diameter back from Revit, then undo it.

    python tools/drives/hydronic.py <alias or path of a model with pipes connected in a piping system> [project folder]

The model is a copy. With a project folder, a throwaway one under the firm's shared drive root, the copy is bound to it
and the choice is recorded there too. Without one nothing is recorded: a copy can still point at the real project's folder.
Look at ev/hydronic-chosen.png (one pipe one size up, the grid lists the same pipes) and ev/hydronic-applied.png
("Applied to the model: 1 diameter." and the new size under "In model mm").
"""
import json, sys; sys.path.insert(0, "tools")

from drive import Drive

DIAMETER = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).AsDouble() * 304.8);'

with Drive("hydronic") as d:
    d.setup("--web", "--model", f"{sys.argv[1]}=hydronic-copy.rvt")
    doc = d.document()
    record = len(sys.argv) > 2
    if record:
        d.act("bind the copy to the throwaway folder", "project.home.set", {"path": sys.argv[2]}, doc)

    def page(step):
        d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/hydronic.ts",
                  d.origin, doc["key"], d.evidence, step, limit=1200, cwd="ts")

    page("record-and-apply" if record else "apply")
    pipe = json.loads((d.evidence / "hydronic-pipe.json").read_text(encoding="utf-8"))
    applied = d.script("diameter after apply", DIAMETER, doc, input={"pipe": pipe["element"]})
    d.check("Revit holds the chosen diameter", abs(applied - pipe["next"]) < 0.11, {"pipe": pipe, "revit": applied})
    page("undo")
    d.until("one Revit undo takes the diameter back", lambda: abs(
        d.script("diameter after undo", DIAMETER, doc, input={"pipe": pipe["element"]}) - pipe["now"]) < 0.11)
