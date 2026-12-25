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
does not see the last run's decisions. After the restart, second-model and Undo checks, a nearby fixture's assigned flow or
fixture units are changed in the copy. If its input is read-only, the drive tries disconnecting one nearby fixture. It keeps
the edit only if the same pipe stays in the same system with a different measured flow. Undo has its own foreground step and
a three-minute limit for activation. When Pe does not list Undo for a Pod, the drive posts it by itself and still fails the
catalog assertion.
Use a model that is not workshared: Pe never saves a central, so the restart of Revit could not keep this copy's edits.
Look at ev/hydronic-chosen.png (one pipe one size up, the grid lists the same pipes), ev/hydronic-applied.png
("Applied to the model: 1 diameter." and the new size under "In model mm"), ev/hydronic-unflagged.png (opened again, the
row still shows the recorded choice and who made it), ev/hydronic-flagged.png ("Needs review: Flow was"),
ev/hydronic-after-host-restart.png, ev/hydronic-after-revit-restart.png, ev/hydronic-second-model.png, and
ev/hydronic-activity.png.
"""
import argparse, json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive, Failed, own_document, reason, short, text_of

DIAMETER = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).AsDouble() * 304.8);'
FLOW = 'Result(doc.GetElement(Arg<string>("pipe")).get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM).AsDouble() * 28.316846592);'
SAVE = """var options = new Autodesk.Revit.DB.SaveAsOptions();
if (doc.IsWorkshared) options.SetWorksharingOptions(new Autodesk.Revit.DB.WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(true);"""
ACTIVATE = 'Result(app.OpenAndActivateDocument(Arg<string>("path")).Document.Title);'
UNDO = """app.PostCommand(Autodesk.Revit.UI.RevitCommandId.LookupPostableCommandId(Autodesk.Revit.UI.PostableCommand.Undo));
Result(true);"""
CHANGE_FLOW = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
var id = Arg<string>("pipe");
Pipe FindPipe() => doc.GetElement(id) as Pipe;
double? Flow() => FindPipe()?.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM)?.AsDouble() * 28.316846592;
var before = Flow();
var system = FindPipe()?.MEPSystem as PipingSystem;
if (system is null || before is not > 0) {
    Result(new { before, after = before, edit = (string)null });
    return;
}
var systemId = system.Id;
var equipment = system.BaseEquipment?.Id;
var at = (FindPipe().Location as LocationCurve).Curve.Evaluate(0.5, true);
bool Physical(Connector port) => port.Domain == Domain.DomainPiping &&
    port.ConnectorType is ConnectorType.End or ConnectorType.Curve;
var nearby = system.Elements.Cast<Element>().OfType<FamilyInstance>().Where(family => family.Id != equipment)
    .SelectMany(family => family.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>() ?? Enumerable.Empty<Connector>())
    .Where(port => Physical(port) && port.IsConnected && port.MEPSystem?.Id == systemId)
    .OrderBy(port => port.Origin.DistanceTo(at)).Take(8)
    .Select(port => (Owner: port.Owner.Id, Port: port.Id)).ToList();
Connector Port(ElementId owner, int port) =>
    (doc.GetElement(owner) as FamilyInstance)?.MEPModel?.ConnectorManager?.Lookup(port);

bool TryChange(string description, Func<bool> change) {
    using var attempt = new TransactionGroup(doc, description);
    attempt.Start();
    using var transaction = new Transaction(doc, description);
    transaction.Start();
    bool edited;
    try { edited = change(); }
    catch (Autodesk.Revit.Exceptions.ArgumentException) { edited = false; }
    catch (Autodesk.Revit.Exceptions.InvalidOperationException) { edited = false; }
    if (!edited) {
        transaction.RollBack();
        attempt.RollBack();
        return false;
    }
    if (transaction.Commit() == TransactionStatus.Committed &&
        Flow() is double after && after >= 0 && Math.Abs(after - before.Value) > 0.05 &&
        FindPipe()?.MEPSystem?.Id == systemId) {
        return attempt.Assimilate() == TransactionStatus.Committed;
    }
    attempt.RollBack();
    return false;
}

string EditConnectedLoad() {
    foreach (var pair in nearby) {
        var fixture = $"fixture {pair.Owner}, port {pair.Port}";
        var units = $"Increase fixture units on {fixture}";
        if (TryChange(units, () => {
            var port = Port(pair.Owner, pair.Port);
            if (port?.AssignedFixtureUnits is not > 0) return false;
            port.AssignedFixtureUnits += 20;
            return true;
        })) return units;
        var flow = $"Increase assigned flow on {fixture}";
        if (TryChange(flow, () => {
            var port = Port(pair.Owner, pair.Port);
            if (port?.AssignedFlow is not > 0) return false;
            port.AssignedFlow *= 1.5;
            return true;
        })) return flow;
    }
    foreach (var pair in nearby) {
        var edit = $"Disconnect fixture {pair.Owner}, port {pair.Port}";
        if (TryChange(edit, () => {
            var port = Port(pair.Owner, pair.Port);
            var peer = port?.AllRefs.Cast<Connector>().FirstOrDefault(other =>
                Physical(other) && other.Owner.Id != pair.Owner && other.MEPSystem?.Id == systemId);
            if (peer is null) return false;
            port.DisconnectFrom(peer);
            return true;
        })) return edit;
    }
    return null;
}

var changed = EditConnectedLoad();
Result(new { before, after = Flow(), edit = changed, candidates = nearby });
"""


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
    d.install_example_pod("hydronic")
    d.install_example_pod("activity")
    shared, project = d.root / "shared", f"Projects/{d.tag}plant"
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run, "--reuse-build",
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
        pipe = {"pipe": state["pipe"]["element"]}
        changed = d.script("change one connected load in the copy", CHANGE_FLOW, state["doc"], input=pipe)
        d.check("Revit gives the same pipe a different flow in its system", bool(changed and changed.get("edit")), changed)
        flow = d.script("independent Revit readback of the pipe flow", FLOW, state["doc"], input=pipe)
        d.check("the new flow survived the transaction", abs(flow - changed["after"]) < 0.001
                and abs(flow - changed["before"]) > 0.05, {"change": changed, "revit": flow})
        page("flagged", state["doc"])

    def part_host_restart() -> None:
        d.command("restart the Host", "python", "tools/acceptance.py", "host", d.run, "--reuse-build", env=firm, limit=1200)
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
    parts.run("host-restart", part_host_restart, "apply")
    parts.run("revit-restart", part_revit_restart, "apply")
    parts.run("second-model", part_second_model, "apply")
    parts.run("control-pod", part_control_pod)
    parts.run("undo", part_undo, "apply")
    parts.run("review", part_review, "apply", "revit-restart")
    parts.finish()
