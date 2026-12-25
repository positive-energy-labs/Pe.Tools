"""Size one pipe in the Hydronic Pod on a real model: choose, apply, read the diameter back from Revit, then undo it.

    python tools/drives/hydronic.py <alias or path of a model with pipes connected in a piping system> [project folder | --own-folder]

The model is a copy. With a project folder, a throwaway one under the firm's shared drive root, the copy is bound to it
and the choice is recorded there too. Without one nothing is recorded: a copy can still point at the real project's folder.
With --own-folder the Host gets a shared drive root inside this run, so nothing reaches the firm's drive, and the page must still show
the recorded choice after it is opened again.
Look at ev/hydronic-chosen.png (one pipe one size up, the grid lists the same pipes) and ev/hydronic-applied.png
("Applied to the model: 1 diameter." and the new size under "In model mm").
"""
import json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance, clean
from drive import Drive

DIAMETER = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).AsDouble() * 304.8);'
# A shared model opens detached, and Revit gives a detached model no path, so it cannot be bound to a folder until it is saved.
SAVE = """var options = new Autodesk.Revit.DB.SaveAsOptions();
if (doc.IsWorkshared) options.SetWorksharingOptions(new Autodesk.Revit.DB.WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(true);"""
# Revit lists and posts its own commands, Undo included, only for the window in front. A drive opens its model without one.
ACTIVATE = 'Result(app.OpenAndActivateDocument(Arg<string>("path")).Document.Title);'

with Drive("hydronic") as d:
    d.setup("--web", "--model", f"{sys.argv[1]}=hydronic-copy.rvt")
    doc = d.document()
    record = len(sys.argv) > 2
    folder = sys.argv[2] if record else None
    # The home starts as a copy of this machine's, and Pe never replaces a person's own Pod of the same name with the shipped one.
    pod = Path(acceptance.load(d.run)["home"]) / "Pods" / "hydronic"
    with d.step("put this checkout's Hydronic Pod in the run's home"):
        if pod.exists():
            shutil.rmtree(clean.long(pod), onexc=clean.writable)
        shutil.copytree(Path("examples/pods/hydronic"), pod)
    if folder == "--own-folder":
        folder, shared = "Projects/alpha", d.root / "shared"
        for made in ("Software/Pe.Tools", folder):
            (shared / made).mkdir(parents=True, exist_ok=True)
        d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, "--web",
                  env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software" / "Pe.Tools")})
        doc = d.document()
    saved = d.root / "docs" / f"{d.tag}hydronic-saved.rvt"
    d.script("save the copy under its own name", SAVE, doc, input={"path": str(saved)})
    doc = d.document(saved.name)
    d.script("bring the copy to the front in Revit", ACTIVATE, doc, input={"path": str(saved)})
    doc = d.document(saved.name)
    if record:
        d.act("bind the copy to the throwaway folder", "project.home.set", {"path": folder}, doc)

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
    if record:
        page("recorded")
