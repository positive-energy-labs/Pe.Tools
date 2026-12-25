"""How long a fan's own read takes, and how long each wider read would add. Changes nothing in the model.

    python tools/drives/fans-read-times.py <alias> <unit>:<element>[,<element>] ... [--again <unit>,<unit>] [--session <name>]

Every read asks Revit through POST /call, with the airflow parameter and search box the Fans page sends. That door does not use the kept
walks of the Fans page, so no time here comes from the Host's cache. One read is thrown away first, because the first read of a model is
slow. The roster read is timed three times. With e3/fans-widen, an edit in Revit while a fan with unread ends is open makes the roster
read and the fan's own read run twice, so their sum is printed as the cost after an edit. --again repeats a fan three more times, to show the spread. These are single reads: a fan that reads on in rounds takes longer.
The report is saved in .private/fans-ready of the main checkout.
"""
import argparse, json, statistics, sys, time; sys.path.insert(0, "tools")

import acceptance
from drive import Drive, Failed, reason

OPENED = "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });"
BOX_IN = 36  # the built-in search box of the ducts criteria

with Drive("fans-read-times") as d:
    ask = argparse.ArgumentParser()
    ask.add_argument("alias")
    ask.add_argument("fans", nargs="+")
    ask.add_argument("--again", default="")
    args = ask.parse_args()
    fans = {int(unit): [int(id) for id in ids.split(",")] for unit, ids in (fan.split(":") for fan in args.fans)}
    again = [int(unit) for unit in args.again.split(",") if unit]
    d.setup("--year", "2026", "--model", f"{args.alias}=A.rvt")
    doc = d.document()
    opened = d.script("how the copy opened", OPENED, doc)
    d.check("the copy is apart from its central", opened["detached"] or not opened["workshared"], opened)

    def native(op, request):
        began = time.monotonic()
        answer = d.request("POST", "/call", {"key": op, "request": request}, doc=doc, limit=900)
        if answer["status"] != 200:
            raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}")
        return answer["body"], round(time.monotonic() - began, 2)

    with d.step("fan roster"):
        page = d.request("POST", "/pe/reads/value", {"read": "fans.roster", "args": {"target": doc["key"]}}, limit=600)["body"]["value"]
        marks = {row["unitId"]: row["mark"] for row in page["rows"]}
        slots = {"terminalFlow": page["activeSlot"]}  # a run has no firm settings, so the page names no other parameter

    def read(id):
        try:
            body, seconds = native("ducts.snapshot.walk", {"slots": slots, "selector": {"kind": "from", "unitId": id, "candidateBoxIn": BOX_IN}})
        except Failed as error:
            return {"id": id, "error": str(error)}
        walk = body["walk"]
        return {"id": id, "seconds": seconds, "documentMs": body["document"]["elapsedMs"], "walkMs": walk["elapsedMs"],
                "elementsReached": walk["elementsReached"], "openEnds": walk["openEnds"], "truncated": walk["truncated"],
                "bytes": len(json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode())}

    def fan(unit):
        own, wider = read(unit), [read(id) for id in fans[unit]]
        failed = [row for row in (own, *wider) if "error" in row]
        return {"mark": marks.get(unit), "unitId": unit, "own": own, "wider": wider,
                "extraSeconds": None if failed else round(sum(row["seconds"] for row in wider), 2)}

    with d.step("one read that does not count"):
        thrown = read(next(iter(fans)))
    print(f"  thrown away: {thrown}", flush=True)
    with d.step("the roster read, three times"):
        roster = [native("ducts.snapshot.roster", {"slots": slots, "selector": {"kind": "roster"}})[1] for _ in range(3)]
    print(f"  roster read: {roster} s", flush=True)
    with d.step("every fan once"):
        rows = [fan(unit) for unit in fans]
    with d.step("some fans again"):
        spread = {unit: [fan(unit) for _ in range(3)] for unit in again}
    for row in rows:
        print(f"  {row['mark'] or '(no mark)'} #{row['unitId']}: {row['extraSeconds']} s extra"
              + ("" if "error" in row["own"] else f"; after an edit in Revit, {statistics.median(roster) + row['own']['seconds']:.2f} s more "
                 f"(roster {statistics.median(roster):.2f} + first walk {row['own']['seconds']:.2f})"), flush=True)
        for one in (row["own"], *row["wider"]):
            print("    " + (f"#{one['id']} FAILED {one['error']}" if "error" in one else
                            f"#{one['id']} {'own' if one is row['own'] else 'wider'}: {one['seconds']} s; document {one['documentMs']} ms, "
                            f"walk {one['walkMs']} ms, {one['elementsReached']} elements, {one['openEnds']} open ends, "
                            f"{'TRUNCATED, ' if one['truncated'] else ''}{one['bytes'] / 1e6:.2f} MB"), flush=True)
    for unit, runs in spread.items():
        first = next(row for row in rows if row["unitId"] == unit)
        print(f"  again {marks.get(unit)}: {[row['extraSeconds'] for row in (first, *runs)]} s extra", flush=True)
    extras = [row["extraSeconds"] for row in rows if row["extraSeconds"] is not None]
    if extras:
        print(f"  extra per fan, one round: median {statistics.median(extras):.1f} s, worst {max(extras):.1f} s, {len(extras)} of {len(rows)} fans",
              flush=True)
    saved = acceptance.main_checkout() / ".private" / "fans-ready" / f"{args.alias}-read-times-{time.strftime('%Y%m%d-%H%M%S')}.json"
    saved.parent.mkdir(parents=True, exist_ok=True)
    saved.write_text(json.dumps({"model": args.alias, "commit": d.commit, "slots": slots, "thrownAway": thrown, "rosterSeconds": roster, "fans": rows, "again": spread},
                                indent=2), encoding="utf-8")
    print(f"  report: {saved}", flush=True)
    d.check("every read answered", len(extras) == len(rows), rows)
