"""Journey J3: a load report's airflow, accepted once, prices that room's terminals; a revised report flags it and changes nothing.

    python tools/drives/report-to-ducts.py <model alias> <load report> <the revised report> --keep

Both reports are copied into the run and only read. The project folder is made inside the run, so nothing on the firm's drive is touched.
A model with no Pe room around a supply terminal gets one drawn round the two closest terminals of one system, in the copy. Such a
room is matched to a report room by hand, so its number proves the path from report to duct, not that the two describe one house.
Look at ev/report-to-ducts-1-accepted.png to -5-ducts-flagged.png.
"""
import json, shutil, sys, uuid; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

from drive import Drive, Failed, reason

FIELDS = ("CFMSupplyActual", "CFMSupplyCooling", "CFMSupplyHeating")

TERMINALS = """using Autodesk.Revit.DB;
Result(new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_DuctTerminal).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
    .Where(t => t.Location is LocationPoint).Select(t => new { uniqueId = t.UniqueId, point = new[] { ((LocationPoint)t.Location).Point.X, ((LocationPoint)t.Location).Point.Y } }));
"""

with Drive("report-to-ducts") as d:
    alias, *sources = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    d.setup("--web", "--model", f"{alias}=A.rvt")
    d.command("build the report reader", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
              "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Debug.R25", "-v", "q")
    shared = d.root / "shared"
    project = f"Projects/{d.tag}house"  # a warm rerun must not see the last one's decisions
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run,
              env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}, limit=1200)
    doc = d.document()
    target = doc["key"]
    d.act("choose the project folder", "project.home.set", {"path": project}, doc)
    reports = [Path(shutil.copy(source, d.root / f"{name}{Path(source).suffix}")) for name, source in zip(("first", "revised"), sources, strict=True)]

    def value(name, read, **args):
        body = {"read": read, "args": {"target": target, **args}}

        def ask():
            answer = d.request("POST", "/pe/reads/value", body, limit=900)
            d.keep(name, {"request": body, **answer})
            if answer["status"] == 409 and "read.refresh-needed" in json.dumps(answer["body"]):  # an input changed while it was read
                return None
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])[:400]}")
            return answer["body"]
        return d.until(name, ask, 900)["value"]

    def draw(terminals):
        """One Pe room round two terminals, through the Rooms command a person uses."""
        level = terminals[0]["levelId"]
        name = next(row["name"] for row in roster["levels"] if row["id"] == level)
        view = plans[name]
        xs, ys = zip(*(points[node["uniqueId"]] for node in terminals))
        west, south, east, north = min(xs) - 1, min(ys) - 1, max(xs) + 1, max(ys) + 1
        route, at = "/pe/route-state/rooms", f"?target={quote(target, safe='')}"
        d.http("stage a room", "POST", f"{route}/apply{at}", {
            "expectedRevision": d.http("rooms revision", "GET", route + at)["revision"], "press": str(uuid.uuid4()), "label": "Draw a room",
            "patches": [{"path": ["writeIntent", "rooms.draw", "edit"], "value": {"value": {
                "view": view, "name": "J3 room", "loops": [[[west, south], [east, south], [east, north], [west, north]]]}}}]})
        work = {"work": {"key": {"binding": "document", "route": "rooms", "target": target},
                         "revision": d.http("rooms new revision", "GET", route + at)["revision"]}}
        d.act("preview the room", "rooms.draw.preview", work, doc)
        d.act("draw the room", "rooms.draw", work, doc)

    first, revised = (d.read(f"read the {path.stem} report", "loads.report", {"path": str(path)}, limit=600) for path in reports)
    airflow = lambda room: {field: (room["values"].get(field) or {}).get("value") for field in FIELDS}
    later = {room["identifier"]: room for room in revised["rooms"]}
    changed = [room for room in first["rooms"] if airflow(room)["CFMSupplyActual"] and (now := later.get(room["identifier"]))
               and airflow(now)["CFMSupplyActual"] != airflow(room)["CFMSupplyActual"]]
    d.check("the revision changes a room's airflow", changed, len(changed))

    roster = value("duct roster", "ducts.roster")
    offered = value("terminals by room", "ducts.room-terminals")
    if not offered["rooms"]:
        # A roster names the terminals and leaves out where they are.
        points = {row["uniqueId"]: row["point"] for row in d.script("where the terminals are", TERMINALS, doc)}
        plans = {row["name"]: row["views"][0]["view"] for row in value("plans", "rooms.plans")["levels"] if row["views"]}
        planned = {row["id"] for row in roster["levels"] if row["name"] in plans}
        supply = [node for node in roster["nodes"] if node["kind"] == "terminal" and node["uniqueId"] in points and node.get("systemName")
                  and node.get("levelId") in planned and "supply" in (node.get("classification") or "").lower()]
        pairs = [(a, b) for i, a in enumerate(supply) for b in supply[i + 1:]
                 if (a["systemName"], a["levelId"]) == (b["systemName"], b["levelId"])]
        d.check("two supply terminals share a system and a level", pairs, {"supply terminals": len(supply), "unplaced": len(offered["unplaced"])})
        draw(min(pairs, key=lambda pair: sum((p - q) ** 2 for p, q in zip(*(points[node["uniqueId"]] for node in pair)))))
        offered = value("terminals by room, drawn", "ducts.room-terminals")
    d.check("a room holds supply terminals", offered["rooms"], offered)

    system_of = {f"UniqueId:{node['uniqueId']}": node.get("systemName") for node in roster["nodes"]}
    chosen = max(offered["rooms"], key=lambda room: (room["label"] in {r["name"] for r in changed}, len(room["terminals"]) > 1))
    system = system_of[chosen["terminals"][0]["terminal"]]
    room = next(row for row in value("house", "rooms.house")["rooms"] if row["subject"] == chosen["room"])
    part = next((row for row in changed if row["name"] == room["name"]), changed[0])
    d.keep("report-to-ducts", {"view": room["view"], "room": room["subject"], "name": room["name"], "part": f"name:[\"{part['identifier']}\"]",
                               "system": system, "report": str(reports[0]), "revised": str(reports[1])}, numbered=False)

    def flows(name):
        """The airflow Ducts prices with, for this room's terminals that are on the shown system."""
        priced = value(name, "ducts.pricing", system=[system])
        ids = {f"UniqueId:{node['uniqueId']}": str(node["id"]) for node in priced["network"]["nodes"]}
        return {row["terminal"]: priced["survey"]["flows"][ids[row["terminal"]]] for row in chosen["terminals"] if row["terminal"] in ids}

    def page(step):
        d.command(f"page {step}", "node", "--import", "jiti/register", "tests/e2e/report-to-ducts.ts", d.origin, target, d.evidence, step,
                  limit=1200, cwd="ts")

    before = flows("flows before")
    d.check("nothing is priced from a room yet", before and not any((flow["source"] or "").startswith("rooms:") for flow in before.values()), before)
    page("accept")
    cfm = airflow(part)["CFMSupplyActual"]
    accepted = d.until("Ducts prices from the accepted airflow", lambda: (now := flows("flows after")) and all(
        (flow["source"] or "").startswith("rooms:") for flow in now.values()) and now, 120)
    share = cfm / len(chosen["terminals"])
    d.check("each terminal has an equal share of the report's number", all(abs(flow["cfm"] - share) < 0.1 for flow in accepted.values()),
            {"report": cfm, "share": share, "flows": accepted})
    page("revise")
    d.check("the revised report changed no duct airflow", (after := flows("flows after the revision")) == accepted, after)
    held = next(row for row in value("house after the revision", "rooms.house")["rooms"] if row["subject"] == room["subject"])
    d.check("the accepted airflow stands and is flagged", len(held["accepted"]) == 1 and abs(held["accepted"][0]["cfm"] - cfm) <= 0.005 and held["review"]["state"] == "changed",
            {"accepted": held["accepted"], "review": held["review"], "report now": airflow(later[part["identifier"]])})
    print(f"  {len(chosen['terminals'])} terminals, {cfm} cfm accepted; the revision says {airflow(later[part['identifier']])['CFMSupplyActual']}")
