"""Kill Revit after a script commits and before it can answer: the Host keeps the request with an unknown outcome and claims nothing about the model.

    python tools/drives/s6-2-kill-before-receipt.py <revit-2026-model.rvt> --keep
"""
import sys; sys.path.insert(0, "tools")
import uuid

from drive import Drive

KILL = 'Transact("Edit before kill", () => doc.ProjectInformation.Name = "__pe_killed__"); System.Diagnostics.Process.GetCurrentProcess().Kill();'
EDIT = """
var one = new FilteredElementCollector(doc).WhereElementIsNotElementType()
    .WherePasses(new ElementMulticategoryFilter(new[] { BuiltInCategory.OST_Walls, BuiltInCategory.OST_DuctCurves })).FirstElement();
if (one is null) throw new InvalidOperationException("The model needs a wall or a duct to delete.");
var uniqueId = one.UniqueId;
Transact("Delete one element", () => doc.Delete(one.Id));
Result(new { uniqueId });
"""

with Drive("s6-2-kill") as d:
    d.setup("--year", "2026", "--model", f"{sys.argv[1]}=A.rvt")
    doc = d.document()

    def run(name, code):
        return {"id": str(uuid.uuid4()), "key": "scripting.execute", "target": doc.get("target", doc), "input": {
            "workspaceKey": "default", "scriptContent": code, "sourceName": f"{name}.cs", "timeoutSeconds": 60, "rollback": False}}

    receipt = d.act("delete one wall or duct", "scripting.execute", run("delete", EDIT)["input"], doc)
    gone = receipt["result"]["data"]["uniqueId"]
    record = next(step["touched"]["record"] for step in receipt["steps"] if step.get("touched", {}).get("kind") == "wrote")
    d.keep("record", record)
    named = [element["uniqueId"] for element in record["deleted"]["elements"]]
    d.check("the deleted element is named by UniqueId, or counted unknown and never guessed",
            gone in named or record["deleted"]["unknown"] >= 1, record["deleted"])
    d.check("the record names the model state before and after", record["before"] and record["after"]
            and record["before"]["basis"]["revision"] < record["after"]["basis"]["revision"], record)
    d.check("the script result and the operation hold the same record", receipt["result"]["changes"]["deleted"] == record["deleted"])

    admission = run("kill", KILL)
    with d.step("commit, then kill Revit before the reply") as row:
        answer = d.request("POST", "/actions", admission)
        row["evidence"] = str(d.keep("kill admission", answer))
    receipt = d.until("the Host settles the killed request", lambda: next(
        (r for r in d.request("GET", f"/actions?id={admission['id']}&wait=10000")["body"] if r["state"] != "running"), None), 180)
    d.keep("killed receipt", receipt)
    d.check("a lost reply is an unknown outcome", receipt["state"] == "unknown", receipt["state"])
    d.check("no step claims a write record", not any(step.get("touched", {}).get("kind") == "wrote" for step in receipt["steps"]), receipt["steps"])
    again = d.request("GET", f"/actions?id={admission['id']}")["body"][0]
    d.check("the receipt reads back unchanged", again["state"] == "unknown" and again["id"] == admission["id"], again["state"])
