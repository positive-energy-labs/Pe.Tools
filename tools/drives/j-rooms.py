"""Journey J-rooms: Rooms load-report match, 2nd Host shared blob read, revision flag, keep-value, and withdraw.

    python tools/drives/j-rooms.py [--model snowdon-26] [--report-v1 <path>] [--report-v2 <path>] [--keep] [--session <name>]

Cloud-box ready: <=10 min, self-contained, detached/local model copy only, zero private fixtures, zero hardcoded user paths,
and --when-idle is OFF by default (Drive still accepts optional --when-idle <minutes> if passed on kp-pc).

How reports are supplied without private fixtures:
  Production loads.report reads Jet databases (.r10/.rh10/.rh9 or 64-hex SHA blob copies) via Pe.Rhvac.Tool and
  Windows' built-in 32-bit Jet driver (SysWOW64 PowerShell). On Windows, this drive synthesizes two tiny 4-room
  reports (v1.r10 and v2.r10) from inline JSON definitions using ADOX.Catalog + Microsoft.Jet.OLEDB.4.0 (the same
  mechanism as tools/release-sandbox/SampleReport.ps1, which runs in bare Windows Sandbox with no RHVAC install).
  Pass --report-v1 and --report-v2 to substitute real .r10 files on kp-pc.

What proves J-rooms WRONG (strictly asserted):
  1. The model copy is not detached/local, or drawn Pe rooms are missing / unreadable in rooms.house.
  2. Choosing v1, matching rooms, or accepting airflows fails to persist or leaves review.state != "unchanged".
  3. A 2nd Host on the same shared project folder fails to read identical decisions, cannot find .pe/blobs/<sha>,
     or reads different rooms/SHA from the nameless .pe/blobs/<sha> copy.
  4. Revising to v2 silently overwrites any accepted CFM, fails to flag a changed room (Kitchen/Hall/Office),
     or falsely flags the unchanged room (Conference).
  5. Clicking Keep fails to clear Needs review while preserving the original CFM, or clicking Withdraw leaves
     an accepted CFM or flag behind, or any browser Runtime.exceptionThrown occurs.

Judgeable screenshot: ev/j-rooms-flagged.png (Rooms page showing Needs review diff on Kitchen before Keep/Withdraw).

Split-off kp-pc sub-step (NOT run here):
  - Live Pea room-match prompt in chat (LLM-assisted room matching).
  - Real client .r10 Jet import from .private/ fixtures.
"""
import argparse, hashlib, json, os, shutil, sys, uuid; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

from drive import Drive, Failed

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
USES = ("CFMSupplyActual", "CFMSupplyCooling", "CFMSupplyHeating")

REPORT_V1 = {
    "title": "J-rooms synthetic v1",
    "systems": [{"Identifier": 31, "Number": 1, "Description": "AHU-1", "CalculatedHeatingLoad": 24000, "CalculatedCoolingSensibleLoadAverage": 18000}],
    "rooms": [
        {"Identifier": 1, "Number": 101, "Description": "Kitchen", "SystemNumber": 1, "CFMSupplyCooling": 120, "CFMSupplyHeating": 150, "CFMSupplyActual": 120},
        {"Identifier": 2, "Number": 102, "Description": "Hall", "SystemNumber": 1, "CFMSupplyCooling": 100, "CFMSupplyHeating": 90, "CFMSupplyActual": 100},
        {"Identifier": 3, "Number": 103, "Description": "Office", "SystemNumber": 1, "CFMSupplyCooling": 200, "CFMSupplyHeating": 180, "CFMSupplyActual": 200},
        {"Identifier": 4, "Number": 104, "Description": "Conference", "SystemNumber": 1, "CFMSupplyCooling": 180, "CFMSupplyHeating": 170, "CFMSupplyActual": 180},
    ],
}
REPORT_V2 = {
    "title": "J-rooms synthetic v2",
    "systems": [{"Identifier": 31, "Number": 1, "Description": "AHU-1", "CalculatedHeatingLoad": 26000, "CalculatedCoolingSensibleLoadAverage": 20500}],
    "rooms": [
        {"Identifier": 1, "Number": 101, "Description": "Kitchen", "SystemNumber": 1, "CFMSupplyCooling": 155, "CFMSupplyHeating": 165, "CFMSupplyActual": 155},
        {"Identifier": 2, "Number": 102, "Description": "Hall", "SystemNumber": 1, "CFMSupplyCooling": 130, "CFMSupplyHeating": 110, "CFMSupplyActual": 130},
        {"Identifier": 3, "Number": 103, "Description": "Office", "SystemNumber": 1, "CFMSupplyCooling": 240, "CFMSupplyHeating": 210, "CFMSupplyActual": 240},
        {"Identifier": 4, "Number": 104, "Description": "Conference", "SystemNumber": 1, "CFMSupplyCooling": 180, "CFMSupplyHeating": 170, "CFMSupplyActual": 180},
    ],
}

SYNTHESIZE_PS1 = r"""param([Parameter(Mandatory)][string]$SpecJson, [Parameter(Mandatory)][string]$OutPath)
$ErrorActionPreference = 'Stop'
if ([IntPtr]::Size -ne 4) { throw 'Run this in 32-bit Windows PowerShell (SysWOW64).' }
if (Test-Path -LiteralPath $OutPath) { Remove-Item -LiteralPath $OutPath -Force }
$spec = Get-Content -LiteralPath $SpecJson -Raw | ConvertFrom-Json
$source = "Provider=Microsoft.Jet.OLEDB.4.0;Data Source=$OutPath"
$catalog = New-Object -ComObject ADOX.Catalog
$null = $catalog.Create($source)
$catalog.ActiveConnection.Close()
$conn = [Data.OleDb.OleDbConnection]::new($source)
$conn.Open()
function Exec([string]$sql) {
  $cmd = $conn.CreateCommand()
  $cmd.CommandText = $sql
  $null = $cmd.ExecuteNonQuery()
  $cmd.Dispose()
}
function Esc([string]$s) { return $s.Replace("'", "''") }
try {
  Exec "CREATE TABLE [Project] ([ProjectTitle] TEXT(80))"
  Exec ("INSERT INTO [Project] VALUES ('{0}')" -f (Esc $spec.title))
  Exec "CREATE TABLE [System] ([Identifier] INT, [Number] INT, [Description] TEXT(80), [CalculatedHeatingLoad] DOUBLE, [CalculatedCoolingSensibleLoadAverage] DOUBLE)"
  foreach ($s in $spec.systems) {
    Exec ("INSERT INTO [System] VALUES ({0}, {1}, '{2}', {3}, {4})" -f $s.Identifier, $s.Number, (Esc $s.Description), $s.CalculatedHeatingLoad, $s.CalculatedCoolingSensibleLoadAverage)
  }
  Exec "CREATE TABLE [Room] ([Identifier] INT, [Number] INT, [Description] TEXT(80), [SystemNumber] INT, [CFMSupplyCooling] DOUBLE, [CFMSupplyHeating] DOUBLE, [CFMSupplyActual] DOUBLE)"
  foreach ($r in $spec.rooms) {
    Exec ("INSERT INTO [Room] VALUES ({0}, {1}, '{2}', {3}, {4}, {5}, {6})" -f $r.Identifier, $r.Number, (Esc $r.Description), $r.SystemNumber, $r.CFMSupplyCooling, $r.CFMSupplyHeating, $r.CFMSupplyActual)
  }
} finally { $conn.Dispose() }
"""


def parse_args():
    parser = argparse.ArgumentParser(description="Journey J-rooms: Rooms load report, shared 2nd Host, revision flag, keep/withdraw.")
    parser.add_argument("--model", default="snowdon-26", help="Model alias (default: snowdon-26)")
    parser.add_argument("--report-v1", type=Path, help="Optional real .r10 report v1 (kp-pc override; default synthesizes from inline JSON)")
    parser.add_argument("--report-v2", type=Path, help="Optional real .r10 report v2 (kp-pc override; default synthesizes from inline JSON)")
    return parser.parse_known_args()[0]


def synthesize_report(d: Drive, name: str, spec: dict) -> Path:
    ps32 = Path(os.environ.get("WINDIR", r"C:\Windows")) / "SysWOW64/WindowsPowerShell/v1.0/powershell.exe"
    script = d.root / "make-report.ps1"
    script.write_text(SYNTHESIZE_PS1, encoding="utf-8")
    spec_path = d.root / f"{name}.json"
    spec_path.write_text(json.dumps(spec, indent=2), encoding="utf-8")
    out = d.root / f"{name}.r10"
    d.command(f"synthesize {out.name} from inline JSON", str(ps32), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
              "-File", str(script), "-SpecJson", str(spec_path), "-OutPath", str(out), limit=120)
    return out


if __name__ == "__main__":
    args = parse_args()
    with Drive("j-rooms") as d:
        d.setup("--web", "--year", "2026", "--model", f"{args.model}=A.rvt")
        d.command("build Pe.Rhvac.Tool", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "build",
                  "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Debug.R25", "-v", "q")

        shared, project = d.root / "shared", f"Projects/{d.tag}j-rooms"
        (shared / "Software/Pe.Tools/Settings").mkdir(parents=True, exist_ok=True)
        (shared / project).mkdir(parents=True, exist_ok=True)
        firm = {"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")}
        d.command("restart Host on isolated shared root", "python", "tools/acceptance.py", "host", d.run, "--web", env=firm, limit=1200)

        doc = d.document()
        target = doc["key"]
        opened = d.script("verify model copy is detached/local", OPENED, doc)
        d.check("the model copy is apart from its central", opened["detached"] or not opened["workshared"], opened)
        d.act("bind project folder", "project.home.set", {"path": project}, doc)

        if args.report_v1 and args.report_v2:
            v1_path = Path(shutil.copy(args.report_v1, d.root / f"v1{args.report_v1.suffix}"))
            v2_path = Path(shutil.copy(args.report_v2, d.root / f"v2{args.report_v2.suffix}"))
        elif args.report_v1 or args.report_v2:
            raise Failed("pass both --report-v1 and --report-v2, or neither")
        else:
            v1_path = synthesize_report(d, "v1", REPORT_V1)
            v2_path = synthesize_report(d, "v2", REPORT_V2)

        v1 = d.read("read v1 load report", "loads.report", {"path": str(v1_path)}, limit=300)
        v2 = d.read("read v2 load report", "loads.report", {"path": str(v2_path)}, limit=300)
        d.check("v1 and v2 reports have distinct SHA-256 and 4 rooms",
                v1["source"]["sha256"] != v2["source"]["sha256"] and len(v1["rooms"]) >= 4 and len(v2["rooms"]) >= 4,
                {"v1": v1["source"], "v2": v2["source"], "rooms": [len(v1["rooms"]), len(v2["rooms"])]})

        house = lambda label: d.value(label, "rooms.house", doc)
        key = lambda cell, subject, product="loads": {"product": product, "cell": cell, "subject": subject}
        record = lambda label, decision, saw: d.act(label, "decisions.record", {"decision": decision, "saw": saw}, doc)

        def draw_room(name: str, view: str, west: float, south: float):
            route, at = "/pe/route-state/rooms", f"?target={quote(target, safe='')}"
            d.http(f"stage room {name}", "POST", f"{route}/apply{at}", {
                "expectedRevision": d.http(f"rooms revision for {name}", "GET", route + at)["revision"],
                "press": str(uuid.uuid4()), "label": f"Draw {name}",
                "patches": [{"path": ["writeIntent", "rooms.draw", "edit"], "value": {"value": {
                    "view": view, "name": name,
                    "loops": [[[west, south], [west + 12, south], [west + 12, south + 10], [west, south + 10]]],
                }}}]})
            work = {"work": {"key": {"binding": "document", "route": "rooms", "target": target},
                             "revision": d.http(f"rooms new revision for {name}", "GET", route + at)["revision"]}}
            d.act(f"preview room {name}", "rooms.draw.preview", work, doc)
            d.act(f"draw room {name}", "rooms.draw", work, doc)

        levels = d.value("read floor plans", "rooms.plans", doc)["levels"]
        plan_view = next((v["view"] for lv in levels for v in lv["views"] if v["type"] == "FloorPlan"), None)
        d.check("model has a FloorPlan view for Rooms", bool(plan_view), levels)

        target_rooms = v1["rooms"][:4]
        for idx, room in enumerate(target_rooms):
            draw_room(room["name"], plan_view, idx * 14.0, 0.0)

        drawn = house("read drawn rooms")
        drawn_by_name = {row["name"]: row for row in drawn["rooms"]}
        d.check("Rooms lists all drawn rooms with zero unread",
                all(r["name"] in drawn_by_name for r in target_rooms) and not drawn["unread"],
                {"drawn": sorted(drawn_by_name), "unread": drawn["unread"]})

        primary = target_rooms[0]
        primary_row = drawn_by_name[primary["name"]]
        primary_id = f'name:["{primary["identifier"]}"]'

        def run_page(step: str, **plan):
            d.keep("j-rooms", plan, numbered=False)
            d.command(f"browser {step}", "node", "--import", "jiti/register", "tests/e2e/j-rooms.ts",
                      d.origin, target, str(d.evidence), step, limit=600, cwd="ts")

        run_page("match-and-accept", view=plan_view, roomSubject=primary_row["subject"], roomName=primary["name"],
                 reportPath=str(v1_path), reportFileName=v1_path.name, reportRoomId=primary_id,
                 expectedCfm=primary["values"]["CFMSupplyActual"]["value"])

        after_ui = house("rooms after UI match and accept")
        after_by_name = {row["name"]: row for row in after_ui["rooms"]}
        d.check("primary room matched and accepted via UI",
                len(after_by_name[primary["name"]]["accepted"]) == 1
                and after_by_name[primary["name"]]["review"]["state"] == "unchanged",
                after_by_name[primary["name"]])

        for room in target_rooms[1:]:
            row = after_by_name[room["name"]]
            d.act(f"match {room['name']}", "rooms.match",
                  {"room": row["subject"], "parts": [{"id": f'name:["{room["identifier"]}"]'}], "saw": row["matchSaw"]}, doc)
        matched = house("rooms after matching remaining rooms")
        matched_by_name = {row["name"]: row for row in matched["rooms"]}
        for room in target_rooms[1:]:
            row = matched_by_name[room["name"]]
            d.act(f"accept {room['name']} cfm", "rooms.accept-cfm", {
                "room": row["subject"], "use": USES[0], "report": matched["report"]["sha256"],
                "cfm": row["offer"][USES[0]], "saw": row["cfmSaw"]}, doc)

        held = house("all rooms accepted under v1")
        d.check("every room is recorded and unchanged under v1",
                all(len(row["accepted"]) == 1 and row["review"]["state"] == "unchanged"
                    for row in held["rooms"] if row["name"] in {r["name"] for r in target_rooms}),
                held["rooms"])

        # 2nd Host pointing at the same shared project folder: reads decisions + nameless .pe/blobs/<sha> copy
        place = {"folder": project, "set": d.read("model decision set", "project.home.get", doc=doc)["set"]}
        mine = d.act("Host 1 reads decisions", "decisions.read", place)["result"]
        peer = d.peer("b", "--host-only")
        peer.command("restart Host 2 on same shared root", "python", "tools/acceptance.py", "host", peer.run, env=firm, limit=1200)
        theirs = peer.act("Host 2 reads decisions", "decisions.read", place)["result"]
        d.check("Host 2 reads identical decisions from shared project folder", theirs == mine and bool(theirs["decisions"]),
                {"host1": len(mine.get("decisions", [])), "host2": len(theirs.get("decisions", []))})

        v1_sha = v1["source"]["sha256"]
        blob_candidates = [p for p in (shared / project).rglob(v1_sha) if p.is_file() and ".pe" in p.parts and "blobs" in p.parts]
        d.check("v1 report is stored in shared .pe/blobs/<sha>", bool(blob_candidates),
                [str(p) for p in (shared / project).rglob("*") if p.is_file()])
        blob_path = blob_candidates[0]
        d.check("shared blob bytes match v1 SHA-256", hashlib.sha256(blob_path.read_bytes()).hexdigest() == v1_sha, str(blob_path))
        peer_read = peer.read("Host 2 reads shared blob by SHA", "loads.report", {"path": str(blob_path)}, limit=300)
        d.check("Host 2 reads identical rooms and SHA from nameless .pe/blobs/<sha>",
                peer_read["source"]["sha256"] == v1_sha and peer_read["rooms"] == v1["rooms"],
                {"source": peer_read["source"], "rooms": len(peer_read["rooms"])})

        # Revise report to v2 and verify flagging + keep-value + withdraw
        v2_source = {field: v2["source"][field] for field in ("fileName", "sha256")}
        record("choose revised v2 report", {
            "kind": "value", "key": key("report", 'name:["project"]'), "label": "Load report", "value": v2_source, "why": "",
            "citations": [{"path": str(v2_path), "sha256": v2_source["sha256"], "label": v2_source["fileName"]}],
        }, held["report"]["saw"])

        flagged = house("rooms under revised v2 report")
        flagged_by_name = {row["name"]: row for row in flagged["rooms"]}
        v1_actual = {r["name"]: r["values"]["CFMSupplyActual"]["value"] for r in target_rooms}
        v2_actual = {r["name"]: r["values"]["CFMSupplyActual"]["value"] for r in v2["rooms"] if r["name"] in v1_actual}
        d.check("revised report flags ONLY changed rooms and moves no accepted CFM",
                all((flagged_by_name[name]["review"]["state"] == "changed") == (v1_actual[name] != v2_actual[name])
                    and flagged_by_name[name]["accepted"][0]["cfm"] == v1_actual[name]
                    for name in v1_actual),
                {name: {"accepted": flagged_by_name[name]["accepted"], "review": flagged_by_name[name]["review"]} for name in v1_actual})

        run_page("flagged-keep-withdraw", view=plan_view, roomSubject=primary_row["subject"], roomName=primary["name"],
                 reportFileName=v2_path.name, oldCfm=v1_actual[primary["name"]], newCfm=v2_actual[primary["name"]])

        settled = house("rooms after Keep and Withdraw")
        settled_by_name = {row["name"]: row for row in settled["rooms"]}
        d.check("withdrawn primary room holds no accepted CFM and no flag",
                settled_by_name[primary["name"]]["accepted"] == [] and settled_by_name[primary["name"]]["review"] is None,
                settled_by_name[primary["name"]])
        d.check("unchanged room remains unchanged and other changed rooms stay flagged",
                all((settled_by_name[name]["review"]["state"] == "changed") == (v1_actual[name] != v2_actual[name])
                    for name in v1_actual if name != primary["name"]),
                {name: settled_by_name[name]["review"] for name in v1_actual})
        d.check("judgeable screenshot ev/j-rooms-flagged.png was saved",
                (d.evidence / "j-rooms-flagged.png").is_file() and (d.evidence / "j-rooms-flagged.png").stat().st_size > 1000)
