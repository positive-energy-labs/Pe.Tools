"""Journey J2: write two fan values, change one by hand, put both back. One goes back; the other is refused with both values.

    python tools/drives/j2-fans-put-back.py <2026 alias>            add --keep to leave Revit open and look at Fans > Put back

`j2-fans-live.py` does the same through the page, with Pea, for a person to watch.
"""
import sys, uuid; sys.path.insert(0, "tools")
from urllib.parse import quote

from drive import Drive

SET = """using Autodesk.Revit.DB;
var id = long.Parse(Arg<string>("parameterId"));
var parameter = doc.GetElement(Arg<string>("uniqueId")).Parameters.Cast<Parameter>().Single(p => p.Id.Value == id);
using var edit = new Transaction(doc, "Hand edit");
edit.Start();
parameter.Set(parameter.HasValue ? parameter.AsDouble() * 1.25 : 1.0);
edit.Commit();
Result(new { raw = parameter.AsDouble() });
"""

with Drive("j2-fans-put-back") as d:
    d.setup("--year", "2026", "--model", f"{next(a for a in sys.argv[1:] if a.endswith('-26'))}=A.rvt")
    doc = d.document()
    target, route = doc["key"], "/pe/route-state/fans"
    at = f"?target={quote(target, safe='')}"

    def value(name, read, **args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]

    def work(name):
        return d.http(name, "GET", route + at)["revision"]

    def stage(name, *patches):
        d.http(name, "POST", f"{route}/apply{at}", {"expectedRevision": work(f"{name}: revision"), "press": str(uuid.uuid4()),
               "label": name, "patches": [{"path": path, "value": {"value": to}} for path, to in patches]})
        return {"work": {"key": {"binding": "document", "route": "fans", "target": target}, "revision": work(f"{name}: new revision")}}

    def by_hand(name, parameter):
        return d.script(name, SET, doc, input={"uniqueId": parameter["uniqueId"], "parameterId": str(parameter["parameterId"])})["raw"]

    roster = value("fan roster", "fans.roster")
    ports = roster["rows"]
    fan = flow = None
    for port in ports:
        calc = value(f"fan {port['mark']}", "fans.calc-detail", mode="fan", unitId=port["unitId"], portIndex=port["portIndex"])
        flow = (calc.get("fan") or {}).get("flowCfm")
        if flow and not calc.get("blockers"):
            fan = port
            break
    d.check("a fan is ready to write", fan, len(ports))

    staged = stage("stage a fan flow",
                   (["writeIntent", "edit"], {"walk": {"unitId": fan["unitId"], "portIndex": fan["portIndex"]}}),
                   (["equipmentFlows", f"UniqueId:{fan['uniqueId']}", "edit"], round(flow * 1.1)))
    planned = d.act("plan", "sheet.plan", staged, doc)["result"]["value"]["writes"]
    empty = [change["was"] for write in planned for change in write.get("changes") or [] if change.get("was") and not change["was"]["hasValue"]]
    for was in empty:
        by_hand("give an empty parameter a value", was)
    if empty:
        d.act("plan again", "sheet.plan", staged, doc)
    applied = d.act("apply", "sheet.apply", staged, doc)
    print(f"  Revit warned: {applied['result']['value'].get('warnings') or 'nothing'}")
    written = [row for row in d.act("what can go back", "fans.written", {}, doc)["result"]["values"] if row["receipt"] == applied["id"]]
    d.check("two values can go back", len(written) >= 2, written)
    kept, edited = written[:2]

    hand = by_hand("change one by hand", edited["value"]["wrote"])
    asked = stage("choose both", (["putBack", "edit"], {"values": [
        {"receipt": row["receipt"], "uniqueId": row["value"]["wrote"]["uniqueId"], "parameterId": row["value"]["wrote"]["parameterId"]}
        for row in (kept, edited)]}))
    d.act("plan the put-back", "fans.plan-put-back", asked, doc)
    back, refused = d.act("put back both", "fans.put-back", asked, doc)["result"]["value"]["values"]
    d.check("the untouched value went back", back["putBack"] and back["current"]["rawValue"] == kept["value"]["was"]["rawValue"], back)
    d.check("the hand edit stayed", not refused["putBack"] and float(refused["current"]["rawValue"]) == hand, refused)
    print(f"  Pe wrote {edited['value']['wrote']['displayValue']}; Revit has {refused['current']['displayValue']}")
    left = d.act("what is left", "fans.written", {}, doc)["result"]["values"]
    d.check("the value that went back is off the list", not any(row["receipt"] == kept["receipt"]
            and row["value"]["wrote"]["uniqueId"] == kept["value"]["wrote"]["uniqueId"]
            and row["value"]["wrote"]["parameterId"] == kept["value"]["wrote"]["parameterId"] for row in left), left)
