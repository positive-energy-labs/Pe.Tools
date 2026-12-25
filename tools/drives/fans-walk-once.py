"""Does Revit run each duct walk once when a duct changes while the Fans page is open? Changes the Comments of one duct, in the copy.

    python tools/drives/fans-walk-once.py <alias> [--unit <element id>] [--session <name>]

The SDK leaves a receipt with its answer for every operation Revit ran, so the walks are counted there, not in the Host. Two rounds: the
open page alone, then the open page while a second read of the same fan starts. In each, no two answers may hold the same elements from
the same start. A pass alone does not prove that walks were shared: the same drive on a commit without e3/walk-once must show a repeat.
The reads are printed as start element, elements, times read and seconds after the change.
"""
import argparse, hashlib, json, re, subprocess, sys, time; sys.path.insert(0, "tools")
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import acceptance
from drive import Drive

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
TOUCH = """using Autodesk.Revit.DB;
using var edit = new Transaction(doc, "Touch one duct");
edit.Start();
doc.GetElement(Arg<string>("duct")).get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(Arg<string>("say"));
Result(edit.Commit().ToString());
"""


def what(row):
    """One walk Revit answered: its operation, where it started and which elements it holds."""
    text = Path(row["path"].replace(".terminal.json", ".response.json")).read_text(encoding="utf-8-sig")
    ids = sorted(set(re.findall(r'"id"\s*:\s*(\d+)', text)))
    start = re.search(r'"startId"\s*:\s*(\d+)', text)
    return row["key"], start and int(start[1]), len(ids), hashlib.sha256(",".join(ids).encode()).hexdigest()[:8]


if __name__ == "__main__":
    with Drive("fans-walk-once") as d:
        ask = argparse.ArgumentParser()
        ask.add_argument("alias")
        ask.add_argument("--unit", type=int)
        args = ask.parse_args()
        d.setup("--year", "2026", "--model", f"{args.alias}=A.rvt")
        d.serve_pages()
        doc = d.document()
        opened = d.script("how the copy opened", OPENED, doc)
        d.check("the copy is apart from its central", opened["detached"] or not opened["workshared"], opened)
        ports = d.value("fan roster", "fans.roster", doc)["rows"]
        fan = next((port for port in ports if args.unit in (None, port["unitId"])), None)
        d.check("the model has the fan", fan, ports)
        walk = d.http("the fan's own walk", "POST", "/call", {"key": "ducts.snapshot.walk", "request": {
            "selector": {"kind": "from", "unitId": fan["unitId"], "candidateBoxIn": 36}}}, doc=doc, limit=900)
        ducts = [segment for segment in walk["segments"] if segment.get("uniqueId")]
        d.check("the walk holds a duct", ducts, len(walk["segments"]))

        def walks():
            rows = d.pe_revit(d.steps[-1], "op", "list", "--id", f"acc-{d.run}", "--tail", "2000")["receipts"]
            return {row["requestId"]: row for row in rows if row["key"].startswith("ducts.snapshot.") and row["path"].endswith(".terminal.json")}

        def settled():
            """The walks so far, once no other has ended for 10 s."""
            seen, since = walks(), time.monotonic()
            while time.monotonic() - since < 10:
                time.sleep(2)
                if (now := walks()).keys() != seen.keys():
                    seen, since = now, time.monotonic()
            return seen

        page = subprocess.Popen(["node", "--import", "jiti/register", "tests/e2e/fans-review-live.ts", d.origin, doc["key"],
                                 f"UniqueId:{fan['uniqueId']}#port:{fan['portIndex']}", str(d.evidence), "nothing is sent"],
                                cwd=acceptance.CHECKOUT / "ts", stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace")
        repeated = {}
        try:
            said = []
            with d.step("the Fans page is open on the fan"):
                for line in page.stdout:
                    said.append(line)
                    if line.startswith("OPEN"):
                        break
            d.check("the page opened", said and said[-1].startswith("OPEN"), "".join(said)[-3000:])
            for name, more in (("the page alone", False), ("the page and a second read", True)):
                with d.step(f"{name}: walks before"):
                    before = settled()
                changed = datetime.now(timezone.utc)
                d.check(f"{name}: a duct changed", d.script("touch a duct", TOUCH, doc, input={
                    "duct": ducts[0]["uniqueId"], "say": f"walk once {time.time():.0f}"}) == "Committed")
                if more:
                    d.keep("second read", d.request("POST", "/pe/reads/value", {"read": "fans.calc-detail", "args": {
                        "target": doc["key"], "mode": "fan", "unitId": fan["unitId"], "portIndex": fan["portIndex"]}}, limit=900))
                with d.step(f"{name}: walks after"):
                    after = settled()
                groups = defaultdict(list)
                for id in after.keys() - before.keys():
                    ended = datetime.fromisoformat(after[id]["when"].replace("Z", "+00:00"))
                    groups[what(after[id])].append(round((ended - changed).total_seconds(), 1))
                for (key, start, count, _), times in sorted(groups.items(), key=lambda group: min(group[1])):
                    print(f"  {name}: {key} from {start or '-'}, {count} elements: {len(times)} times, ended at {sorted(times)} s", flush=True)
                d.check(f"{name}: the fan was read again", any(start == fan["unitId"] for _, start, *_ in groups), [list(group) for group in groups])
                repeated |= {f"{name}: {group}": times for group, times in groups.items() if len(times) > 1}
        finally:
            page.stdin.close()
            page.wait(60)
        d.check("Revit ran no walk twice", not repeated, repeated)
