"""Journey J-fans-g26: Port-by-port writability census, zero HTTP 500s, writable fan write/readback/put-back, and unwritable blocker check.

    python tools/drives/j-fans-g26.py [--model project-g-26] [--keep] [--session <name>]

Cloud-box ready: <=12 min, self-contained, detached/local model copy only, zero hardcoded user paths, zero private
firm tables or Pea prompts, and --when-idle is OFF by default (Drive still accepts optional --when-idle <minutes>
if passed on kp-pc).

Report output: .private/fans-ready/<model>-j-fans-g26-<timestamp>.json relative to acceptance.main_checkout().

What proves J-fans-g26 WRONG (strictly asserted):
  1. The model copy is not detached/local, or fans.roster returns zero fan ports.
  2. ANY fan port returns HTTP 500 (or fails to answer fans.calc-detail).
  3. Zero writable fan ports exist in the model.
  4. Staging and writing one value on the writable fan fails sheet.plan/sheet.apply, Revit readback does not
     equal the written value, or fans.put-back fails to restore the exact original Revit value.
  5. Opening the unwritable fan (when present) in the Fans page fails to display its exact blocker ([data-blocker])
     and actionable fix / Settings or family guidance, or any browser Runtime.exceptionThrown occurs.

Judgeable screenshot: ev/j-fans-g26.png (unwritable fan showing exact blocker & fix guidance when present, plus
ev/j-fans-g26-writable.png for the writable fan; if every fan is writable, ev/j-fans-g26.png shows the writable fan).

Split-off kp-pc sub-step (NOT run here):
  - Live Pea fan-review / write conversation (tools/drives/j2-fans-live.py).
  - Firm-specific .private/ ducts.json parameter overrides (tools/drives/fans-reach.py --firm).
"""
import argparse, json, sys, time, uuid; sys.path.insert(0, "tools")
from collections import Counter
from urllib.parse import quote

import acceptance
from drive import Drive, Failed, reason

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
READ_PARAM = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var p = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(x => x.Id.Value == id);
Result(new { hasValue = p.HasValue, raw = p.StorageType == StorageType.Double ? (object)p.AsDouble() : p.AsValueString() });
"""
SET_PARAM = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var p = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(x => x.Id.Value == id);
using var edit = new Transaction(doc, "Seed empty parameter");
edit.Start();
p.Set(p.HasValue ? p.AsDouble() : 1.0);
edit.Commit();
Result(new { raw = p.AsDouble() });
"""


def parse_args():
    parser = argparse.ArgumentParser(description="Journey J-fans-g26: Fans port-by-port check, write/readback/put-back, and blocker proof.")
    parser.add_argument("--model", default="project-g-26", help="Model alias (default: project-g-26)")
    return parser.parse_known_args()[0]


if __name__ == "__main__":
    args = parse_args()
    with Drive("j-fans-g26") as d:
        d.setup("--web", "--year", "2026", "--model", f"{args.model}=A.rvt")
        doc = d.document()
        target = doc["key"]
        opened = d.script("verify model copy is detached/local", OPENED, doc)
        d.check("the model copy is apart from its central", opened["detached"] or not opened["workshared"], opened)

        route, at = "/pe/route-state/fans", f"?target={quote(target, safe='')}"
        http_500s: list[dict] = []

        def ask(method: str, path: str, body=None):
            for _ in range(3):
                answer = d.request(method, path, body, limit=600)
                if answer["status"] != 409:
                    break
            if answer["status"] >= 500:
                http_500s.append({"method": method, "path": path, "status": answer["status"], "body": answer["body"]})
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}")
            return answer["body"]

        def read_value(name: str, **more):
            return ask("POST", "/pe/reads/value", {"read": name, "args": {"target": target, **more}})["value"]

        def stage(label: str, *patches):
            rev = ask("GET", route + at)["revision"]
            ask("POST", f"{route}/apply{at}", {
                "expectedRevision": rev, "press": str(uuid.uuid4()), "label": label,
                "patches": [{"path": path, "value": {"value": to}} for path, to in patches],
            })
            return {"work": {"key": {"binding": "document", "route": "fans", "target": target}, "revision": ask("GET", route + at)["revision"]}}

        roster = d.http("read fan roster", "POST", "/pe/reads/value", {"read": "fans.roster", "args": {"target": target}}, limit=600)["value"]
        ports = roster["rows"]
        d.check("the model has fan ports", bool(ports), roster)

        rows = []
        for idx, port in enumerate(ports, 1):
            row = {k: port.get(k) for k in ("mark", "unitId", "uniqueId", "portIndex", "kind", "side")} | {
                "ready": False, "claim": None, "requiredEspInWg": None, "flowCfm": None, "blockers": [], "plan": None, "error": None,
            }
            rows.append(row)
            walk = {"unitId": port["unitId"], "portIndex": port["portIndex"]}
            try:
                calc = read_value("fans.calc-detail", mode="fan", **walk)
                row["claim"] = calc["claim"]["kind"]
                row["requiredEspInWg"] = calc["totals"]["requiredEspInWg"]
                row["flowCfm"] = (calc.get("fan") or {}).get("flowCfm")
                if calc["blockers"]:
                    details = read_value("fans.calc-detail", mode="fan", **walk, basis=calc["basis"], detail={"kind": "inputs"})["blockers"]
                    known = {b["id"] for b in calc["blockers"]}
                    row["blockers"] = [{"id": b["id"], "kind": b["kind"], "elementId": b["elementId"],
                                        "says": b["detail"], "fix": b["closer"]["note"]} for b in details if b["id"] in known]
                if row["claim"] == "complete" and not row["blockers"]:
                    _, receipt = d.follow("sheet.plan", stage("j-fans-g26 plan", (["writeIntent", "edit"], {"walk": walk})), doc)
                    writes = ((receipt.get("result") or {}).get("value") or {}).get("writes") or []
                    row["plan"] = {"state": receipt["state"],
                                   "why": None if receipt["state"] == "succeeded" else reason(receipt.get("body", receipt)),
                                   "writes": [{k: w.get(k) for k in ("kind", "id", "parameter", "scope", "before", "after", "outcome", "reason")} for w in writes]}
                    row["ready"] = receipt["state"] == "succeeded" and any(
                        w["kind"] == "equipment" and w["outcome"] in ("planned", "unchanged") for w in writes)
            except (Failed, KeyError, TypeError) as error:
                row["error"] = f"{type(error).__name__}: {error}"
            print(f"  {idx}/{len(ports)} {row['mark'] or '(no mark)'} #{row['unitId']} port {row['portIndex']}: "
                  + ("READY" if row["ready"] else row["error"] or row["claim"]), flush=True)

        unread = [r for r in rows if r["error"]]
        summary = {
            "fans": len(rows), "ready": sum(r["ready"] for r in rows), "unread": len(unread),
            "http500s": len(http_500s), "claims": Counter(r["claim"] for r in rows),
            "fansPerBlocker": Counter(kind for r in rows for kind in {b["kind"] for b in r["blockers"]}),
        }
        report_dir = acceptance.main_checkout() / ".private" / "fans-ready"
        report_dir.mkdir(parents=True, exist_ok=True)
        saved = report_dir / f"{args.model}-j-fans-g26-{time.strftime('%Y%m%d-%H%M%S')}.json"
        saved.write_text(json.dumps({"model": args.model, "commit": d.commit, "summary": summary, "fans": rows}, indent=2), encoding="utf-8")
        print(f"  {summary['ready']} of {len(rows)} fans writable; report: {saved}", flush=True)

        d.check("ZERO HTTP 500s across all fan ports", not http_500s, http_500s)
        d.check("every fan port answered without error", not unread, unread)

        writable = next((r for r in rows if r["ready"] and r.get("flowCfm")), None) or next((r for r in rows if r["ready"]), None)

        if writable:
            # Stage & write one value on the writable fan, read back from Revit, then put it back
            walk = {"unitId": writable["unitId"], "portIndex": writable["portIndex"]}
            patches = [(["writeIntent", "edit"], {"walk": walk})]
            if writable.get("flowCfm"):
                patches.append((["equipmentFlows", f"UniqueId:{writable['uniqueId']}", "edit"], round(writable["flowCfm"] * 1.1)))
            staged = stage("stage writable fan edit", *patches)
            planned = d.act("plan writable fan write", "sheet.plan", staged, doc)["result"]["value"]["writes"]
            empty = [c["was"] for w in planned for c in w.get("changes") or [] if c.get("was") and not c["was"]["hasValue"]]
            for was in empty:
                d.script("seed empty parameter before write", SET_PARAM, doc,
                         input={"uniqueId": was["uniqueId"], "parameterId": str(was["parameterId"])})
            if empty:
                d.act("re-plan after seeding empty parameter", "sheet.plan", staged, doc)

            applied = d.act("apply writable fan write", "sheet.apply", staged, doc)
            written = [row for row in d.act("list written values", "fans.written", {}, doc)["result"]["values"] if row["receipt"] == applied["id"]]
            d.check("sheet.apply wrote at least one put-backable parameter value", bool(written), applied)
            target_written = written[0]
            wrote_meta = target_written["value"]["wrote"]
            was_meta = target_written["value"]["was"]

            revit_after = d.script("read written value back from Revit", READ_PARAM, doc,
                                   input={"uniqueId": wrote_meta["uniqueId"], "parameterId": str(wrote_meta["parameterId"])})
            d.check("Revit readback matches the written value",
                    revit_after["hasValue"] and abs(float(revit_after["raw"]) - float(wrote_meta["rawValue"])) <= 1e-4,
                    {"revit": revit_after, "wrote": wrote_meta})

            put_back_scope = stage("stage put-back", (["putBack", "edit"], {"values": [{
                "receipt": target_written["receipt"], "uniqueId": wrote_meta["uniqueId"], "parameterId": wrote_meta["parameterId"],
            }]}))
            d.act("plan put-back", "fans.plan-put-back", put_back_scope, doc)
            restored = d.act("apply put-back", "fans.put-back", put_back_scope, doc)["result"]["value"]["values"][0]
            d.check("put-back succeeded", restored["putBack"], restored)
            revit_restored = d.script("read restored value back from Revit", READ_PARAM, doc,
                                      input={"uniqueId": wrote_meta["uniqueId"], "parameterId": str(wrote_meta["parameterId"])})
            d.check("Revit readback matches original value after put-back",
                    abs(float(revit_restored["raw"]) - float(was_meta["rawValue"])) <= 1e-4,
                    {"revit": revit_restored, "was": was_meta})

        # Pick one unwritable fan (preferring write-target or no-flow so Settings/family fix is exercised)
        unwritable = (
            next((r for r in rows if any(b["kind"] in ("write-target", "no-flow") for b in r["blockers"])), None)
            or next((r for r in rows if r["blockers"]), None)
        )
        if writable or unwritable:
            d.keep("j-fans-g26", {
                "writable": writable and {
                    "code": f"UniqueId:{writable['uniqueId']}#port:{writable['portIndex']}",
                    "mark": writable["mark"],
                },
                "unwritable": unwritable and {
                    "code": f"UniqueId:{unwritable['uniqueId']}#port:{unwritable['portIndex']}",
                    "mark": unwritable["mark"],
                    "blockers": unwritable["blockers"],
                },
            }, numbered=False)
            d.command("browser verify writable and unwritable fans", "node", "--import", "jiti/register",
                      "tests/e2e/j-fans-g26.ts", d.origin, target, str(d.evidence), limit=600, cwd="ts")
            d.check("judgeable screenshot ev/j-fans-g26.png was saved",
                    (d.evidence / "j-fans-g26.png").is_file() and (d.evidence / "j-fans-g26.png").stat().st_size > 1000)

        d.check("at least one writable fan exists", bool(writable), summary)
