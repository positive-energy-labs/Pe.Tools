"""How many fans of a model could take their required static pressure if every inferred join were accepted and every read reached far
enough, and what still stops the rest. Changes nothing in the model.

    python tools/drives/fans-reach.py <alias> [--firm <ducts.json>] [--session <name>]

It reads a copy, opened apart from its central, and measures these cases: today; further, which reads on as e3/fans-widen does (every
unread end of a round, skipping what an earlier read brought in, 4 rounds, no joins accepted) and gives reads and seconds per round; (a) every inferred join accepted; (b) as (a), and each
open end that only continues outside the read is read from there, until nothing new is found; (c) as (b), with the parameter names of
--firm. That file is read once, at the start, and everything after uses the run's own copy of it. The numbers come from the product's own calculation over the same Revit reads the Host makes.
Seconds count each read once per fan, also when
another fan made the same read. Today and (a) are also asked of the Host, with the joins staged in the run's own Work, and must agree. (b) and (c) have no Host answer,
because the product does not read that far yet. A fan counts as writable when its claim is complete and nothing blocks it.
The report is saved in .private/fans-ready of the main checkout. It holds the names of families and parameters.
"""
import argparse, json, statistics, subprocess, sys, time, uuid; sys.path.insert(0, "tools")
from collections import Counter
from pathlib import Path
from urllib.parse import quote

import acceptance
from drive import Drive, Failed, reason

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
SLOW = 900  # seconds for one read of Revit

with Drive("fans-reach") as d:
    ask = argparse.ArgumentParser()
    ask.add_argument("alias")
    ask.add_argument("--firm", type=Path)
    args = ask.parse_args()
    firm = None
    if args.firm:
        try:
            firm = args.firm.read_bytes()  # the only time the firm's folder is touched
        except OSError as error:
            print(f"  the firm file could not be read, so case c is left out: {type(error).__name__}", flush=True)
    d.setup("--year", "2026", "--model", f"{args.alias}=A.rvt")
    parameters = None
    if firm is not None:
        copy = d.root / "firm-ducts.json"
        copy.write_bytes(firm)
        parameters = json.loads(copy.read_text(encoding="utf-8-sig")).get("parameters") or {}
        print(f"  the firm file names {len(parameters)} parameters", flush=True)
    doc = d.document()
    target = doc["key"]
    opened = d.script("how the copy opened", OPENED, doc)
    d.check("the copy is apart from its central", opened["detached"] or not opened["workshared"], opened)

    def host(method, path, body=None, header=None):
        for _ in range(3):
            answer = d.request(method, path, body, doc=header, limit=SLOW)
            if answer["status"] != 409:  # the read's inputs changed while it ran
                break
        if answer["status"] != 200:
            raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}")
        return answer["body"]

    def native(op, request):
        return host("POST", "/call", {"key": op, "request": request}, doc)

    def value(name, **more):
        return host("POST", "/pe/reads/value", {"read": name, "args": {"target": target, **more}})["value"]

    def product(ports):
        """What the Host itself says about each fan now."""
        rows = {}
        for port in ports:
            try:
                calc = value("fans.calc-detail", mode="fan", unitId=port["unitId"], portIndex=port["portIndex"])
                rows[f"{port['unitId']}:{port['portIndex']}"] = {
                    "claim": calc["claim"]["kind"], "requiredEspInWg": calc["totals"]["requiredEspInWg"],
                    "blockers": sorted(f"{b['kind']} {b['elementId']}" for b in calc["blockers"])}
            except Failed as error:
                rows[f"{port['unitId']}:{port['portIndex']}"] = {"error": str(error)}
        return rows

    with d.step("fan roster"):
        ports = [{key: row.get(key) for key in ("mark", "unitId", "portIndex")} for row in value("fans.roster")["rows"]]
    d.check("the model has fans", ports)
    with d.step("today, asked of the Host"):
        asked = {"today": product(ports)}
    with d.step("loss tables"):
        rules = subprocess.run(["node", "--import", "jiti/register", "tests/e2e/fans-reach.ts", "--tables"], cwd="ts", check=True,
                               capture_output=True, text=True, encoding="utf-8").stdout
        tables = native("ducts.tables", {"ids": json.loads(rules)})
    d.keep("fans-reach-given", {"ports": ports, "tables": tables, "parameters": parameters}, numbered=False)

    reads, broken = 0, []
    with d.step("measure") as row:
        err = d.evidence / "fans-reach.err"
        row["evidence"] = str(err)
        with err.open("wb") as stderr, subprocess.Popen(
                ["node", "--import", "jiti/register", "tests/e2e/fans-reach.ts", str(d.evidence)], cwd="ts", stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=stderr, text=True, encoding="utf-8") as measure:
            for line in measure.stdout:
                said = json.loads(line)
                if "done" in said:
                    print(f"  case {said['done']} " + (f"FAILED: {said['error']}" if "error" in said else f"measured, {reads} reads so far"), flush=True)
                    if "error" in said:
                        broken.append(said)
                    continue
                reads += 1
                asking, began = said["read"], time.monotonic()
                file = d.evidence / f"reach-read-{reads:03d}.json"
                try:
                    op = "ducts.snapshot.roster" if asking["selector"]["kind"] == "roster" else "ducts.snapshot.walk"
                    file.write_text(json.dumps(native(op, asking)), encoding="utf-8")
                    answer = {"file": str(file), "seconds": round(time.monotonic() - began, 2)}
                except Failed as error:
                    answer = {"error": str(error)}
                measure.stdin.write(json.dumps(answer) + "\n")
                measure.stdin.flush()
        if measure.returncode:
            raise Failed(f"exit {measure.returncode}", output=err.read_text(encoding="utf-8", errors="replace"))
    cases = {name: json.loads((d.evidence / f"fans-reach-{name}.json").read_text(encoding="utf-8"))
             for name in ("today", "further", "a", "b", "c") if (d.evidence / f"fans-reach-{name}.json").is_file()}

    d.check("today and case a were measured", {"today", "a"} <= cases.keys(), broken)
    route, at = "/pe/route-state/duct-systems", f"?target={quote(target, safe='')}"
    with d.step("stage the accepted joins in the run's own Work"):
        if cases["a"]["accepted"]:
            host("POST", f"{route}/apply{at}", {
                "expectedRevision": host("GET", route + at)["revision"], "press": str(uuid.uuid4()), "label": "fans-reach",
                "patches": [{"path": ["assumptions", key, "edit"], "value": {"value": {"kind": "verdict", "verdict": "connect"}}}
                            for key in cases["a"]["accepted"]]})
    with d.step("case a, asked of the Host"):
        asked["a"] = product(ports)

    differ = {}
    for name, host_rows in asked.items():
        for row in cases[name]["rows"]:
            key, theirs = f"{row['unitId']}:{row['portIndex']}", host_rows[f"{row['unitId']}:{row['portIndex']}"]
            ours = {"claim": row["claim"], "requiredEspInWg": row["requiredEspInWg"],
                    "blockers": sorted(f"{b['kind']} {b['elementId']}" for b in row["blockers"])}
            if (row["error"] is not None) != ("error" in theirs) or row["error"] is None and ours != theirs:
                differ[f"{name} {key}"] = {"measured": row["error"] or ours, "host": theirs}

    def why(blocker):
        if blocker["kind"] == "inferred-join":
            return "join accepted, still open" if blocker["accepted"] else "join that cannot be accepted"
        return "open end, outside the read" if blocker["kind"] == "open-end" and "outside this read" in blocker["says"] else blocker["kind"]

    extra = {}
    for name, case in cases.items():
        rows = case["rows"]
        stops = Counter(kind for row in rows for kind in {why(b) for b in row["blockers"]})
        print(f"  case {name}: {sum(row['writable'] for row in rows)} of {len(rows)} writable, {len(case['accepted'])} joins accepted in "
              f"{case['rounds']} rounds{'' if case['settled'] else ', NOT SETTLED'}; "
              f"{sum(row['error'] is not None for row in rows)} failed. Fans per blocker: {dict(stops.most_common())}", flush=True)
        for row in rows:
            each = (row["reads"] or {}).get("each", [])
            more = [read for read in each if read["why"] != "fan"]
            grew = f"{row['reads']['elementsBefore']} -> {row['reads']['elementsAfter']} elements, " if each else ""
            print(f"    {row['mark'] or '(no mark)'} port {row['portIndex']}: "
                  + ("WRITABLE" if row["writable"] else f"FAILED {row['error']}" if row["error"] else
                     ", ".join(f"{count} {kind}" for kind, count in Counter(why(b) for b in row["blockers"]).items()) or row["claim"])
                  + f"; {grew}{len(more)} more reads, {sum(read['seconds'] for read in more):.1f} s"
                  + (", STOPPED AT THE READ LIMIT" if row["reads"] and row["reads"]["stoppedAtLimit"] else ""), flush=True)
            if name == "further" and row["error"] is None:
                extra[f"{row['mark'] or '#' + str(row['unitId'])} port {row['portIndex']}"] = sum(read["seconds"] for read in more)
                for number in sorted({read["round"] for read in more}):
                    seconds = [read["seconds"] for read in more if read["round"] == number]
                    print(f"      round {number}: {len(seconds)} reads, {sum(seconds):.1f} s, {min(seconds):.2f} to {max(seconds):.2f} s each", flush=True)
            if name in ("further", "b"):
                for read in more:
                    print(f"      from #{read['id']} ({read['why']}): {read['seconds']} s; walk {read['walkMs']} ms, document "
                          f"{read['documentMs']} ms, {read['elementsReached']} elements, {read['openEnds']} open ends", flush=True)
    if extra:
        print(f"  reading further adds, per fan port: median {statistics.median(extra.values()):.1f} s, worst {max(extra.values()):.1f} s; "
              f"{sum(seconds > 3 for seconds in extra.values())} of {len(extra)} over 3 s", flush=True)
    saved = acceptance.main_checkout() / ".private" / "fans-ready" / f"{args.alias}-reach-{time.strftime('%Y%m%d-%H%M%S')}.json"
    saved.parent.mkdir(parents=True, exist_ok=True)
    saved.write_text(json.dumps({"model": args.alias, "commit": d.commit, "host": asked, "differ": differ, "cases": cases}, indent=2),
                     encoding="utf-8")
    print(f"  report: {saved}", flush=True)
    d.check("the Host agrees on today and on case a", not differ, differ)
    d.check("every case was measured", not broken, broken)
