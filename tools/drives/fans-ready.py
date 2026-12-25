"""Which fans of a model can take their required static pressure, and why the others cannot. Changes nothing in the model.

    python tools/drives/fans-ready.py <alias> [--look <element id>] [--find <element id>,<element id>] [--session <name>]

It reads a copy, opened apart from its central, and asks for Write's plan only: a plan is Revit's own check and writes nothing.
A fan that cannot be read is reported and the rest are still read. Parameter names are the built-in defaults, because a run has
its own empty settings. --look also saves what that element is, what its connectors join, and what those neighbours join, and prints none of the names.
--find also says which of those elements each unit's own read holds, and the reason it gives for each.
The report is printed, and saved as .private/fans-ready/<alias>-<time>.json in the main checkout.
"""
import argparse, json, sys, time, uuid; sys.path.insert(0, "tools")
from collections import Counter
from urllib.parse import quote

import acceptance
from drive import Drive, Failed, reason

OPENED = """using Autodesk.Revit.DB;
Result(new {
    detached = doc.IsDetached, workshared = doc.IsWorkshared, modified = doc.IsModified,
    links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>()
        .Select(link => new { status = link.GetLinkedFileStatus().ToString(), loaded = RevitLinkType.IsLoaded(doc, link.Id) })
});
"""

LOOK = """using Autodesk.Revit.DB;
Connector[] Ends(Element e) => (e is MEPCurve curve ? curve.ConnectorManager : (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors
    .Cast<Connector>().Where(c => (c.ConnectorType & ConnectorType.Physical) != 0).ToArray();
object[] Joins(Element e) => Ends(e)?.Select(c => (object)new {
    index = c.Id, domain = c.Domain.ToString(), type = c.ConnectorType.ToString(),
    shape = c.Domain == Domain.DomainHvac ? c.Shape.ToString() : null, connected = c.IsConnected,
    joins = c.AllRefs.Cast<Connector>().Where(o => o.Owner.Id != e.Id)
        .Select(o => new { id = o.Owner.Id.Value, category = o.Owner.Category?.Name, index = o.Id, type = o.ConnectorType.ToString() }).ToArray()
}).ToArray();
string Name(ElementId id) => doc.GetElement(id)?.Name;
object Describe(Element e) => new {
    id = e.Id.Value, category = e.Category?.Name, kind = e.GetType().Name, type = Name(e.GetTypeId()),
    family = (doc.GetElement(e.GetTypeId()) as ElementType)?.FamilyName, group = Name(e.GroupId), designOption = e.DesignOption?.Name,
    created = Name(e.CreatedPhaseId), demolished = Name(e.DemolishedPhaseId), connectors = Joins(e)
};
var element = doc.GetElement(new ElementId(ELEMENTL));
var neighbours = ((element == null ? null : Ends(element)) ?? new Connector[0]).SelectMany(c => c.AllRefs.Cast<Connector>())
    .Select(o => o.Owner).Where(o => o.Id != element.Id).GroupBy(o => o.Id.Value).Select(g => g.First()).ToArray();
Result(new { found = element != null, element = element == null ? null : Describe(element), neighbours = neighbours.Select(Describe).ToArray() });
"""

args = argparse.ArgumentParser()
args.add_argument("alias")
args.add_argument("--look", type=int)
args.add_argument("--find", type=lambda ids: [int(id) for id in ids.split(",")], default=[])
args, _ = args.parse_known_args()
alias = args.alias
with Drive("fans-ready") as d:
    d.setup("--year", "2026", "--model", f"{alias}=A.rvt")
    doc = d.document()
    target = doc["key"]
    opened = d.script("how the copy opened", OPENED, doc)
    d.check("the copy is apart from its central", opened["detached"] or not opened["workshared"], opened)
    print(f"  {sum(link['loaded'] for link in opened['links'])} of {len(opened['links'])} Revit links are loaded: "
          f"{dict(Counter(link['status'] for link in opened['links']))}", flush=True)
    private = acceptance.main_checkout() / ".private" / "fans-ready"
    private.mkdir(parents=True, exist_ok=True)
    if args.look is not None:
        look = private / f"{alias}-element-{args.look}.json"
        try:
            look.write_text(json.dumps(d.script("look at one element", LOOK.replace("ELEMENT", str(args.look)), doc), indent=2), encoding="utf-8")
            print(f"  element {args.look}: {look}", flush=True)
        except Failed as error:
            print(f"  element {args.look} could not be read: {error}", flush=True)
    route, at = "/pe/route-state/fans", f"?target={quote(target, safe='')}"

    def ask(method, path, body=None):
        for _ in range(3):
            answer = d.request(method, path, body, limit=600)
            if answer["status"] != 409:  # the read's inputs changed while it ran
                break
        if answer["status"] != 200:
            raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}")
        return answer["body"]

    def read(name, **args):
        return ask("POST", "/pe/reads/value", {"read": name, "args": {"target": target, **args}})["value"]

    def scope(walk):
        """Choose which fan Write covers. This is a draft in the run's own Host."""
        ask("POST", f"{route}/apply{at}", {"expectedRevision": ask("GET", route + at)["revision"], "press": str(uuid.uuid4()),
            "label": "fans-ready", "patches": [{"path": ["writeIntent", "edit"], "value": walk and {"value": {"walk": walk}}}]})
        return {"work": {"key": {"binding": "document", "route": "fans", "target": target}, "revision": ask("GET", route + at)["revision"]}}

    def judge(row, port):
        """Fill in one fan's row as far as the Host answers."""
        walk = {"unitId": port["unitId"], "portIndex": port["portIndex"]}
        calc = read("fans.calc-detail", mode="fan", **walk)
        row.update(claim=calc["claim"]["kind"], requiredEspInWg=calc["totals"]["requiredEspInWg"], coverage=calc["claim"]["coverage"])
        if calc["blockers"]:
            details = read("fans.calc-detail", mode="fan", **walk, basis=calc["basis"], detail={"kind": "inputs"})["blockers"]
            known = {blocker["id"] for blocker in calc["blockers"]}
            row["blockers"] = [{"kind": b["kind"], "elementId": b["elementId"], "says": b["detail"], "fix": b["closer"]["note"]}
                               for b in details if b["id"] in known]
        if row["claim"] == "complete":
            _, receipt = d.follow("sheet.plan", scope(walk), doc)
            writes = ((receipt.get("result") or {}).get("value") or {}).get("writes") or []
            row["plan"] = {"state": receipt["state"], "why": None if receipt["state"] == "succeeded" else reason(receipt.get("body", receipt)),
                           "writes": [{key: write.get(key) for key in ("kind", "id", "parameter", "scope", "before", "after", "outcome", "reason")}
                                      for write in writes]}
            row["ready"] = receipt["state"] == "succeeded" and any(
                write["kind"] == "equipment" and write["outcome"] in ("planned", "unchanged") for write in writes)

    roster = d.http("fan roster", "POST", "/pe/reads/value", {"read": "fans.roster", "args": {"target": target}}, limit=600)["value"]
    ports = roster["rows"]
    d.check("the model has fans", ports, roster)
    for unit, mark in {port["unitId"]: port["mark"] for port in ports}.items() if args.find else ():
        answer = d.request("POST", "/call", {"key": "ducts.snapshot.walk", "request": {
            "selector": {"kind": "from", "unitId": unit, "candidateBoxIn": 36}}}, doc=doc, limit=600)
        if answer["status"] != 200:
            print(f"  {mark} #{unit}: its read could not be searched: {reason(answer['body'])}", flush=True)
            continue
        reasons = {element["id"]: element.get("reason") for element in answer["body"]["nodes"] + answer["body"]["segments"]}
        print(f"  {mark} #{unit} reads: " + ", ".join(f"{id} {reasons.get(id, 'NOT IN THE READ')}" for id in args.find), flush=True)
    rows = []
    for number, port in enumerate(ports, 1):
        row = {key: port.get(key) for key in ("mark", "unitId", "portIndex", "kind", "side")} | {
            "ready": False, "claim": None, "blockers": [], "plan": None, "error": None}
        rows.append(row)
        try:
            judge(row, port)
        except (Failed, KeyError, TypeError) as error:
            row["error"] = f"{type(error).__name__}: {error}"
        print(f"  {number}/{len(ports)} {row['mark'] or '(no mark)'} #{row['unitId']} port {row['portIndex']}: "
              + ("READY" if row["ready"] else row["error"] or row["claim"]) + f" {row.get('requiredEspInWg') or ''}", flush=True)
        for blocker in row["blockers"]:
            print(f"      {blocker['kind']} at #{blocker['elementId']}: {blocker['says']}. {blocker['fix']}", flush=True)
        if row["plan"] and not row["ready"]:
            print(f"      Write: {row['plan']['why'] or 'plans no required static pressure'}", flush=True)

    unread = [row for row in rows if row["error"]]
    summary = {"fans": len(rows), "ready": sum(row["ready"] for row in rows), "unread": len(unread),
               "claims": Counter(row["claim"] for row in rows),
               "fansPerBlocker": Counter(kind for row in rows for kind in {blocker["kind"] for blocker in row["blockers"]})}
    saved = private / f"{alias}-{time.strftime('%Y%m%d-%H%M%S')}.json"
    saved.write_text(json.dumps({"model": alias, "commit": d.commit, "airflow": roster["slots"], "activeAirflow": roster["activeSlot"],
                                 "summary": summary, "fans": rows}, indent=2), encoding="utf-8")
    print(f"  {summary['ready']} of {len(rows)} fans can be written. Fans per blocker: {dict(summary['fansPerBlocker'])}\n  report: {saved}")

    d.serve_pages()
    looks = {}
    for row, port in zip(rows, ports):  # one fan for each kind of blocker, and one that is ready
        for kind in [blocker["kind"] for blocker in row["blockers"]] or ["ready" if row["ready"] else "no-plan"]:
            looks.setdefault(kind, f"UniqueId:{port['uniqueId']}#port:{port['portIndex']}")
    d.keep("fans-look", looks, numbered=False)
    d.command("look at the Fans page", "node", "--import", "jiti/register", "tests/e2e/fans-look.ts", d.origin, target, d.evidence,
              limit=900, cwd="ts")
    d.check("nothing in the copy changed", (after := d.script("the copy after", OPENED, d.document())) == opened, after)
    d.check("every fan answered", not unread, unread)
