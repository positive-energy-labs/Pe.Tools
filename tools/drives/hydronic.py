"""Size one pipe in the Hydronic Pod on a real model: choose, record, apply, read the diameter back from Revit,
reopen and see the recorded choice unflagged, change what the choice was based on and see the Pod ask for a review,
survive a Host restart and a Revit restart, keep a second model's values apart, open the Activity control Pod without
Revit and store nothing, and finally bring the copy to the front and undo an applied diameter with one Revit undo.

    python tools/drives/hydronic.py --model snowdon-26
    python tools/drives/hydronic.py <alias or path of a model with pipes connected in a piping system>

The model is a copy, saved under its own name and bound to a project folder made inside the run, so nothing reaches a real
project's folder. A shared model opens detached with no path, so it is saved before binding to a project folder. The home
starts as a copy of this machine's and Pe never replaces a person's own Pod of the same name with the shipped one, so this
checkout's Hydronic and Activity Pods are copied into the run's home. The project folder name includes d.tag so a warm rerun
does not see the last run's decisions. The pipe's flow is changed by deleting one piece of equipment of its system, in the
copy, and letting Revit work the flow out again. Bringing the copy to the front (OpenAndActivateDocument) and posting Revit
Undo run last in their own part: without a front window Revit lists no Undo command, and bringing a firm model to the front
has hung for 10 minutes before, so it gets 3 minutes at the end after every other part has run. When Pe does not list Undo for
a Pod, the drive posts it by itself, so the last check then says only that a Pod cannot find it.
Use a model that is not workshared: Pe never saves a central, so the restart of Revit could not keep this copy's edits.
Look at ev/hydronic-chosen.png (one pipe one size up, the grid lists the same pipes), ev/hydronic-applied.png
("Applied to the model: 1 diameter." and the new size under "In model mm"), ev/hydronic-unflagged.png (opened again, the
row still shows the recorded choice and who made it), ev/hydronic-flagged.png ("Needs review: Flow was"),
ev/hydronic-after-host-restart.png, ev/hydronic-after-revit-restart.png, ev/hydronic-second-model.png, and
ev/hydronic-activity.png.
"""
import argparse, json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance, clean
from drive import Drive, Failed, own_document, reason, short, text_of

DIAMETER = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).AsDouble() * 304.8);'
SAVE = """var options = new Autodesk.Revit.DB.SaveAsOptions();
if (doc.IsWorkshared) options.SetWorksharingOptions(new Autodesk.Revit.DB.WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(true);"""
ACTIVATE = 'Result(app.OpenAndActivateDocument(Arg<string>("path")).Document.Title);'
UNDO = """app.PostCommand(Autodesk.Revit.UI.RevitCommandId.LookupPostableCommandId(Autodesk.Revit.UI.PostableCommand.Undo));
Result(true);"""
UNLOAD = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
var id = Arg<string>("pipe");
var pipe = doc.GetElement(id) as Pipe;
double? Flow() => (doc.GetElement(id) as Pipe)?.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM)?.AsDouble() * 28.316846592;
var before = Flow();
var system = pipe?.MEPSystem as PipingSystem;
string gone = null;
double? after = null;
if (pipe is not null && system is not null && before is > 0) {
    foreach (var load in system.Elements.Cast<Element>().Select(e => e.Id).ToList()) {
        if (load == pipe.Id) continue;
        using var change = new Transaction(doc, "Take one load off the system");
        change.Start();
        doc.Delete(load);
        doc.Regenerate();
        after = Flow();
        if (after > 0 && Math.Abs(after.Value - before.Value) > 0.05) { change.Commit(); gone = load.ToString(); break; }
        change.RollBack();
    }
}
Result(new { before, after, gone });
"""


def install_pod(d: Drive, name: str) -> None:
    """Put this checkout's copy of an example Pod into the run's isolated home."""
    pod = Path(acceptance.load(d.run)["home"]) / "Pods" / name
    with d.step(f"put this checkout's {name} Pod in the run's home"):
        if pod.exists():
            shutil.rmtree(clean.long(pod), onexc=clean.writable)
        shutil.copytree(Path("examples/pods") / name, pod)


class Parts:
    def __init__(self, d: Drive):
        self.d, self.results = d, {}

    def run(self, name: str, fn, *needs: str):
        if missing := [need for need in needs if self.results.get(need)]:
            self.results[name] = f"not run, because it needs {', '.join(missing)}"
            return print(f"NOT RUN {name}: it needs {', '.join(missing)}", flush=True)
        self.results[name] = "it did not end"
        try:
            value = fn()
        except Exception as error:
            if self.d.watch["back"] or self.d.watch["late"]:
                raise
            self.results[name] = short(str(error)) if isinstance(error, Failed) else self.d.between_steps(error, error.__traceback__)
            return print(f"PART FAILED {name}, going on with what does not need it", flush=True)
        self.results[name] = None
        print(f"PART PASSED {name}", flush=True)
        return value

    def finish(self) -> None:
        if failed := {name: why for name, why in self.results.items() if why}:
            raise Failed("\n  ".join(f"part {name}: {why}" for name, why in failed.items()))


parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("alias", nargs="?", help="Model alias or path (default: snowdon-26)")
parser.add_argument("--model", dest="model", default="snowdon-26", help="Model alias or path (default: snowdon-26)")
parser.add_argument("--keep", action="store_true", help="Leave Revit open after a pass")
parser.add_argument("--session", help="Share an open Revit session by name")
parser.add_argument("--when-idle", type=float, default=None, help="Optional (kp-pc only; default off): wait for N idle minutes")
options = parser.parse_args()
alias = options.alias or options.model

with Drive("hydronic") as d:
    d.setup("--web", "--model", f"{alias}=hydronic-copy.rvt")
    install_pod(d, "hydronic")
    install_pod(d, "activity")
    shared, project = d.root / "shared", f"Projects/{d.tag}plant"
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run,
              env=firm, limit=1200)
    doc = d.document()
    saved = d.root / "docs" / f"{d.tag}hydronic-saved.rvt"
    d.script("save the copy under its own name", SAVE, doc, input={"path": str(saved)})
    doc = d.document(saved.name)
    before_bind = d.read("the copy's project folder before binding", "project.home.get", doc=doc)
    if before_bind.get("state") == "moved-or-copy":
        d.act("claim the copy's new location", "project.home.answer", {"answer": "moved"}, doc)
    d.act("bind the copy to the run's project folder", "project.home.set", {"path": project}, doc)

    state: dict = {"doc": doc, "pipe": None}
    session = f"acc-{d.run}"

    def page(step: str, target: dict | None = None, *extra: str) -> str:
        key = target["key"] if isinstance(target, dict) else "-"
        return d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/hydronic.ts",
                         d.origin, key, d.evidence, step, *extra, limit=1200, cwd="ts")

    def part_apply() -> None:
        page("record-and-apply", state["doc"])
        pipe = json.loads((d.evidence / "hydronic-pipe.json").read_text(encoding="utf-8"))
        applied = d.script("diameter after apply", DIAMETER, state["doc"], input={"pipe": pipe["element"]})
        d.check("Revit holds the chosen diameter", abs(applied - pipe["next"]) < 0.11, {"pipe": pipe, "revit": applied})
        state["pipe"] = pipe

    def part_reopen() -> None:
        page("unflagged", state["doc"])

    def part_review() -> None:
        changed = d.script("take one load off the pipe's system", UNLOAD, state["doc"], input={"pipe": state["pipe"]["element"]})
        d.check("Revit gives the pipe another flow", bool(changed and changed.get("gone")), changed)
        page("flagged", state["doc"])

    def part_host_restart() -> None:
        d.command("restart the Host", "python", "tools/acceptance.py", "host", d.run, env=firm, limit=1200)
        state["doc"] = d.document(saved.name)
        page("after-host-restart", state["doc"])

    def part_revit_restart() -> None:
        old_fence = state["doc"]["fence"]
        d.sdk("restart Revit", "session", "hr", "--id", session, "--restart", "--unsaved", "keep", limit=900)
        wanted = saved.name.lower()
        names = {wanted, f"{saved.stem.lower()}_detached"}

        def reopened():
            found, _ = own_document(d.sessions(), d.run, names)
            return found if found and found["fence"] != old_fence else None

        d.until("Revit reopened the saved model with a new fence", reopened, 240)
        state["doc"] = d.document(saved.name)
        kept = d.script("diameter after Revit restart", DIAMETER, state["doc"], input={"pipe": state["pipe"]["element"]})
        d.check("Revit still holds the chosen diameter after restart", abs(kept - state["pipe"]["next"]) < 0.11,
                {"pipe": state["pipe"], "revit": kept})
        page("after-revit-restart", state["doc"])

    def part_second_model() -> None:
        source_copy = Path(acceptance.load(d.run)["docs"][0])
        second_path = d.root / "docs" / f"{d.tag}hydronic-second.rvt"
        with d.step("copy the model for the second-model check"):
            shutil.copyfile(source_copy, second_path)
        d.open_model("open the second model", second_path, *acceptance.detach(second_path))
        second_doc = d.document(second_path.name)
        try:
            page("second-model", second_doc)
        finally:
            d.sdk("close the second model", "doc", "close", "--id", session, "--doc", second_doc["openId"],
                  "--unsaved", "discard")

    def read_value(name: str, read: str, args: dict, limit: float = 120):
        body = {"read": read, "args": args}

        def ask():
            answer = d.request("POST", "/pe/reads/value", body, limit=limit)
            d.keep(name, {"request": body, **answer})
            if answer["status"] == 409 and "read.refresh-needed" in json.dumps(answer["body"]):
                return None
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}", output=text_of(answer["body"]))
            return answer["body"]

        return d.until(name, ask, limit)["value"]

    def part_control_pod() -> None:
        before_work = d.http("Work before Activity Pod", "GET", "/pe/route-state")
        product = read_value("Activity Pod declares no product store", "pods.product", {"pod": "activity"})
        d.check("Activity Pod has no cells or readings", product is None, product)
        page("control-pod", None)
        after_work = d.http("Work after Activity Pod", "GET", "/pe/route-state")
        d.check("Activity Pod stored no Work",
                after_work == before_work and not any("activity" in json.dumps(row).lower() for row in after_work),
                {"before": before_work, "after": after_work})

    def part_undo() -> None:
        d.script("bring the copy to the front in Revit", ACTIVATE, state["doc"], input={"path": str(saved)}, limit=180)
        state["doc"] = d.document(saved.name)
        before = d.script("diameter before undo-apply", DIAMETER, state["doc"], input={"pipe": state["pipe"]["element"]})
        undo_target = state["pipe"]["now"] if abs(before - state["pipe"]["now"]) > 0.11 else state["pipe"]["next"]
        page("apply-for-undo", state["doc"], str(undo_target))
        applied = d.script("diameter before undo", DIAMETER, state["doc"], input={"pipe": state["pipe"]["element"]})
        d.check("Revit holds the diameter to undo", abs(applied - undo_target) < 0.11,
                {"before": before, "target": undo_target, "revit": applied})
        said = page("undo", state["doc"])
        listed = "NOT LISTED" not in said
        if not listed:
            d.script("post Revit's Undo without the Page", UNDO, state["doc"])
        d.until("one Revit undo takes the diameter back", lambda: abs(
            d.script("diameter after undo", DIAMETER, state["doc"], input={"pipe": state["pipe"]["element"]}) - before) < 0.11)
        d.check("a Pod finds Revit's Undo command", listed, said)

    parts = Parts(d)
    parts.run("apply", part_apply)
    parts.run("reopen", part_reopen, "apply")
    parts.run("review", part_review, "apply")
    parts.run("host-restart", part_host_restart, "apply")
    parts.run("revit-restart", part_revit_restart, "apply")
    parts.run("second-model", part_second_model, "apply")
    parts.run("control-pod", part_control_pod)
    parts.run("undo", part_undo, "apply")
    parts.finish()
