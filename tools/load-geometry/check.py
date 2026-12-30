"""Draw a rooms.envelope answer on plans, and count it against the glass, walls and heights a person typed into RHVAC.

    python tools/load-geometry/check.py <alias.envelope.json> <picture-folder> [alias.inputs.json] [alias.schedule.json]

The first file is what `mise run read-houses` (ts/tests/proofs/houses.proof.ts) writes. The person's file is a list of rooms with their walls,
glass and doors. Needs matplotlib. Rooms are matched by name only, so a room renamed since then counts as not matched.
"""
import collections, json, math, re, sys
from pathlib import Path

NAMES = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
GLASS = ("window", "glass-door", "skylight")
FACE = {"outdoors": "tab:red", "region": "silver", "enclosed": "tab:orange", "ground": "tab:brown", "unresolved": "magenta"}
OPENING = {"window": "tab:blue", "glass-door": "tab:cyan", "opaque-door": "saddlebrown", "skylight": "gold", "unresolved": "magenta"}


def filled(answer):
    """The wire leaves nulls out; put back the ones this program asks for."""
    data = answer["envelope"]
    for r in data["regions"]:
        r.setdefault("ceiling", None)
        for f in r["faces"]: f.setdefault("azimuthDegrees", None)
    for o in data["openings"]:
        for k in ("azimuthDegrees", "overhangDepthFt", "overhangAboveFt", "sillFt", "glassSqft"): o.setdefault(k, None)
        for part in o["regions"]: part.setdefault("face", None)
    return answer


def scheduled(answer, path):
    """Pair each unit on the architect's schedule with the closest opening on the same facade, each used once. A mark that starts with a digit is a door, glass or not."""
    data = answer["envelope"]
    up = {f["source"]: f["planUpAzimuthDegrees"] for f in data["frames"]}
    units, left = json.load(open(path))["units"], glass(data, (*GLASS, "opaque-door", "unresolved"))
    facing = {o["id"]: "NESW"[round((o["azimuthDegrees"] - up[o["source"]]) % 360 / 90) % 4] for o in left if o["azimuthDegrees"] is not None}
    costs = sorted((abs(o["widthFt"] - w) + abs(o["heightFt"] - h), i, o["id"]) for i, (mark, way, w, h, _) in enumerate(units) for o in left
                   if facing.get(o["id"]) == way and (o["kind"] != "window" if mark[0].isdigit() else o["kind"] in GLASS))
    used, by = {}, {o["id"]: o for o in left}
    for cost, i, o in costs:
        if i not in used and o not in used.values() and cost <= 0.35 * (units[i][2] + units[i][3]): used[i] = o
    close = 0
    for i, (mark, way, w, h, sqft) in enumerate(units):
        o = by.get(used.get(i))
        near = o and abs(o["widthFt"] - w) <= 1 / 3 and abs(o["heightFt"] - h) <= 1 / 3
        close += bool(near)
        print(f"  {mark:4} {way} {w:6.2f}x{h:5.2f}", f"model {o['widthFt']:6.2f}x{o['heightFt']:5.2f} {o['areaSqft']:6.0f} sf of {sqft:.0f}, over {o['overhangDepthFt'] or 0:.1f}, regions {len(o['regions'])}, {o['kind']}{'' if near else '  SIZE'}" if o else "NOT FOUND")
    missed = collections.Counter()
    for i, (mark, way, w, h, _) in enumerate(units):
        if i in used: continue
        fits = [o for o in data["openings"] if o["id"] not in used.values() and abs(o["widthFt"] - w) + abs(o["heightFt"] - h) <= 0.35 * (w + h)
                and (o["kind"] != "window" if mark[0].isdigit() else o["kind"] in GLASS)]
        for o in fits: o["way"] = "?" if o["azimuthDegrees"] is None else "NESW"[round((o["azimuthDegrees"] - up[o["source"]]) % 360 / 90) % 4]
        fits = [o for o in fits if o["way"] in (way, "?")] or [o for o in fits if o["beyond"] == "outdoors"]
        best = min(fits, key=lambda o: abs(o["widthFt"] - w) + abs(o["heightFt"] - h), default=None)
        answer = "absent" if best is None else best["beyond"] if best["beyond"] != "outdoors" else "wrong side or paired elsewhere"
        missed[answer] += 1
        print(f"  missed {mark}: {answer}", "" if best is None else f"{best['way']} {best['widthFt']:.2f}x{best['heightFt']:.2f} at {[round(c) for c in best['centre']]} {best['unresolved']}")
    print("missed, by what the read said:", dict(missed))
    print(f"schedule: {len(units)} units, found {len(used)} on the right side, {close} within 4 inches both ways")
    for o in left:
        if o["id"] not in used.values(): print(f"  extra {facing.get(o['id'])} {o['widthFt']:.2f}x{o['heightFt']:.2f} at {[round(c) for c in o['centre']]} {o['kind']} {o['sizeFrom']} regions {len(o['regions'])} {o['unresolved']}")


def direction(azimuth):
    return "?" if azimuth is None else NAMES[int((azimuth + 22.5) // 45) % 8]


def glass(answer, kinds=GLASS):
    return [o for o in answer["openings"] if o["kind"] in kinds and o["beyond"] == "outdoors"]


def summary(answer):
    data = answer["envelope"]
    regions, openings = data["regions"], data["openings"]
    print("frames", *[{k: f[k] for k in ("source", "linkRotationDegrees", "projectAngleDegrees", "planUpAzimuthDegrees", "looksDefault", "wallFeet")} for f in data["frames"]], sep="\n  ")
    print("views", *[(v["name"], v["floorZ"], v["regionSource"], v["problems"][:3], sum(r["view"] == v["view"] for r in regions)) for v in data["views"]], sep="\n  ")
    feet = collections.Counter()
    for r in regions:
        for f in r["faces"]: feet[f["beyond"]] += f["lengthFt"]
    print("face feet", {k: round(v) for k, v in feet.items()}, "unresolved %.1f%%" % (100 * feet["unresolved"] / max(1, sum(feet.values()))))
    print("openings", dict(collections.Counter((o["kind"], o["beyond"]) for o in openings)), "with a region", sum(bool(o["regions"]) for o in openings), "with a face", sum(any(r["face"] for r in o["regions"]) for o in openings))
    print("size from", dict(collections.Counter(o["sizeFrom"] for o in openings)), "direction from", dict(collections.Counter(o["directionFrom"] for o in openings)))
    print("problems", dict(collections.Counter(p for o in openings for p in o["unresolved"])))
    for side in ("above", "below"):
        share = collections.Counter()
        for r in regions:
            for c in r[side]: share[c["beyond"]] += c["share"] * r["sqft"]
        print(side, {k: round(v) for k, v in share.items()}, "of", round(sum(r["sqft"] for r in regions)))
    print("no ceiling", sum(r["ceiling"] is None for r in regions), "types", len(data["types"]), "layered", sum(bool(t["layers"]) for t in data["types"]), "rated", sum(bool(t["ratings"]) for t in data["types"]))
    coverage = data["coverage"]
    print("coverage", {k: len(v) if k.startswith("openings") else v for k, v in coverage.items() if k != "panelsWithoutGlass"})
    places = {"in openings": sum(len(o["elements"]) for o in openings), "repeated": len(coverage["openingsRepeated"]), "between regions": len(coverage["openingsBetweenRegions"]), "elsewhere": len(coverage["openingsElsewhere"]),
              "not read": len(coverage["openingsNotRead"]), "panels without glass": sum(p["count"] for p in coverage["panelsWithoutGlass"])}
    print("opening elements", coverage["openingElements"], places, "adds up" if sum(places.values()) == coverage["openingElements"] else "DOES NOT ADD UP")
    print("elsewhere", *[f"{n} {why}" for why, n in collections.Counter(e["reason"] for e in coverage["openingsElsewhere"]).most_common()], sep="\n  ")
    print("not read", *[f"{n} {what}" for what, n in collections.Counter(f"{e['type']}: {e['reason']}" for e in coverage["openingsNotRead"]).most_common()], sep="\n  ")


def at(values, i, missing=0):
    return values[i] if i < len(values) else missing


def person(path):
    rooms = {}
    for r in json.load(open(path))["Room"]:
        times = r.get("Occurrences") or 1
        walls, panes = [], []
        for i, length in enumerate(r["WallLength"]):
            if length: walls.append((NAMES[r["WallDirection"][i]] if i < len(r["WallDirection"]) else "?", length * times))
        for i, (w, h) in enumerate(zip(r["GlassWidth"], r["GlassHeight"])):
            if not w * h: continue
            wall = at(r["GlassReference"], i) - 1
            sky = str(at(r["GlassSkyLight"], i, "False")) != "False"
            way = "sky" if sky else NAMES[r["WallDirection"][wall]] if 0 <= wall < len(r["WallDirection"]) else "?"
            panes.append((way, w * h * max(1, at(r["GlassOccurrences"], i, 1)) * times, w, h, at(r["GlassOverhangProjection"], i)))
        rooms.setdefault(key(r["Description"]), []).append(dict(name=r["Description"], sqft=r["Length"] * r["Width"], height=r["Height"], walls=walls, glass=panes))
    return rooms


def key(name):
    """A room's name without punctuation or the architect's room number, which the model writes at both ends."""
    return re.sub(r"[^a-z0-9]", "", re.sub(r"^\d+[a-z]?\s|\s\d+[a-z]?$", "", name.lower().strip()))


def table(title, person_side, model_side):
    print(title)
    for k in [*NAMES, "sky", "?"]:
        if person_side[k] or model_side[k]: print(f"  {k:>3} person {person_side[k]:7.0f}  model {model_side[k]:7.0f}")
    print(f"  all person {sum(person_side.values()):7.0f}  model {sum(model_side.values()):7.0f}")


def turned(typed, steps):
    """The person's rooms with every direction moved clockwise by steps of 45 degrees."""
    move = lambda way: NAMES[(NAMES.index(way) + steps) % 8] if way in NAMES else way
    return {k: [{**r, "walls": [(move(way), feet) for way, feet in r["walls"]], "glass": [(move(way), *rest) for way, *rest in r["glass"]]} for r in rooms]
            for k, rooms in typed.items()}


def compare(answer, path):
    """Count both as typed and, when the person rounded the whole house to a neighbouring compass point, after undoing that."""
    data, typed = answer["envelope"], person(path)
    mine = collections.Counter()
    for o in glass(data): mine[direction(o["azimuthDegrees"])] += o["areaSqft"]
    def shared(steps):
        theirs = collections.Counter()
        for rooms in turned(typed, steps).values():
            for r in rooms:
                for way, sqft, *_ in r["glass"]: theirs[way] += sqft
        return sum(min(mine[way], theirs[way]) for way in NAMES)
    best = max((0, 1, -1), key=shared)
    for steps in dict.fromkeys((0, best)):
        print(f"person's directions moved by {steps * 45} degrees")
        count(data, turned(typed, steps))


def count(data, typed):
    tables = {"glass sqft": (collections.Counter(), collections.Counter()), "outside wall feet": (collections.Counter(), collections.Counter())}
    for rooms in typed.values():
        for r in rooms:
            for way, sqft, *_ in r["glass"]: tables["glass sqft"][0][way] += sqft
            for way, feet in r["walls"]: tables["outside wall feet"][0][way] += feet
    for o in glass(data): tables["glass sqft"][1]["sky" if o["kind"] == "skylight" else direction(o["azimuthDegrees"])] += o["areaSqft"]
    for r in data["regions"]:
        for f in r["faces"]:
            if f["beyond"] == "outdoors": tables["outside wall feet"][1][direction(f["azimuthDegrees"])] += f["lengthFt"]
    for title, sides in tables.items(): table(title, *sides)
    hits = collections.Counter()
    for r in data["regions"]:
        found = typed.get(key(r["name"]), [])
        if len(found) != 1: hits["rooms not matched by name"] += 1; continue
        typed_room = found[0]
        hits["rooms matched"] += 1
        hits["area within 10%"] += abs(r["sqft"] - typed_room["sqft"]) <= 0.1 * typed_room["sqft"]
        if r["ceiling"]: hits["height within 1 ft of average"] += abs(r["ceiling"]["averageFt"] - typed_room["height"]) <= 1
        mine = collections.Counter()
        for o in glass(data):
            for part in o["regions"]:
                if part["region"] == r["id"]: mine["sky" if o["kind"] == "skylight" else direction(o["azimuthDegrees"])] += o["areaSqft"] * part["share"]
        theirs = collections.Counter()
        for way, sqft, *_ in typed_room["glass"]: theirs[way] += sqft
        for way in {*mine, *theirs}:
            if mine[way] < 1 and theirs[way] < 1: continue
            state = "both" if mine[way] >= 1 and theirs[way] >= 1 else "model only" if mine[way] >= 1 else "person only"
            hits[f"room and direction: {state}"] += 1
            if state == "both": hits["both, area within 20%"] += abs(mine[way] - theirs[way]) <= 0.2 * theirs[way]
            print(f"  {r['name'][:28]:28} {way:>3} person {theirs[way]:6.0f} model {mine[way]:6.0f} {state}")
    print(dict(hits), "person's rooms", sum(map(len, typed.values())))


def draw(answer, folder, alias):
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    data = answer["envelope"]
    owner = {r["id"]: r["view"] for r in data["regions"]}
    up = {f["source"]: f["planUpAzimuthDegrees"] for f in data["frames"]}
    folder.mkdir(parents=True, exist_ok=True)
    for v in data["views"]:
        regions = [r for r in data["regions"] if r["view"] == v["view"]]
        if not regions: continue
        xs, ys = zip(*[p[:2] for r in regions for loop in r["loops"] for p in loop])
        wide, deep = max(xs) - min(xs) + 24, max(ys) - min(ys) + 24
        fig, ax = plt.subplots(figsize=(16, max(5, 16 * deep / wide)))
        for r in regions:
            loop = max(r["loops"], key=len)
            ax.fill(*zip(*[p[:2] for p in loop]), color="0.95", zorder=0)
            for f in r["faces"]: ax.plot(*zip(f["from"], f["to"]), color=FACE[f["beyond"]], lw=2.2 if f["beyond"] != "region" else 1)
            c = [sum(p[i] for p in loop) / len(loop) for i in (0, 1)]
            tall = r["ceiling"] and f"{r['ceiling']['lowestFt']:.1f}/{r['ceiling']['averageFt']:.1f}/{r['ceiling']['highestFt']:.1f}"
            over = " ".join(f"{c['beyond'][:4]}{c['share']:.0%}" for c in r["above"])
            ax.text(*c, f"{r['name'][:22]}\n{tall}\n{over}", fontsize=5.5, ha="center", va="center")
        for o in data["openings"]:
            views = {owner[p["region"]] for p in o["regions"]}
            if (v["view"] not in views) if views else not v["floorZ"] <= o["centre"][2] < v["floorZ"] + 9: continue
            x, y, _ = o["centre"]
            if o["azimuthDegrees"] is None: ax.plot(x, y, "s", color=OPENING[o["kind"]], ms=6); continue
            a = math.radians(o["azimuthDegrees"] - up[o["source"]])
            n, h = (math.sin(a), math.cos(a)), o["widthFt"] / 2
            colour = OPENING[o["kind"]] if o["regions"] else "magenta"
            ax.plot([x - n[1] * h, x + n[1] * h], [y + n[0] * h, y - n[0] * h], color=colour, lw=4, solid_capstyle="butt")
            ax.annotate("", (x + n[0] * 3, y + n[1] * 3), (x, y), arrowprops=dict(arrowstyle="->", color=colour))
            ax.text(x + n[0] * 5, y + n[1] * 5, f"{direction(o['azimuthDegrees'])} {o['widthFt']:.1f}x{o['heightFt']:.1f}\nover {o['overhangDepthFt'] or 0:.1f}", fontsize=5, color=colour, ha="center", va="center")
        if data["frames"]:
            a = -math.radians(max(data["frames"], key=lambda f: f["wallFeet"])["planUpAzimuthDegrees"])
            ax.annotate("N", (max(xs) + 4, max(ys)), (max(xs) + 4 + 8 * math.sin(a), max(ys) + 8 * math.cos(a)), arrowprops=dict(arrowstyle="<-"), annotation_clip=False)
        ax.set(title=f"{alias} {v['name']} ({v['regionSource']}): red outdoors, orange enclosed, grey region, magenta unresolved. Labels: ceiling low/average/high, share above", aspect="equal")
        fig.savefig(folder / f"{alias}-{re.sub(r'[^A-Za-z0-9]+', '-', v['name'])}.png", dpi=110, bbox_inches="tight"); plt.close(fig)


if __name__ == "__main__":
    source = Path(sys.argv[1])
    record = json.loads(source.read_text(encoding="utf-8"))
    print({k: v for k, v in record.items() if k != "answer"})
    summary(filled(record["answer"]))
    for reference in sys.argv[3:]: (scheduled if "schedule" in reference else compare)(record["answer"], reference)
    draw(record["answer"], Path(sys.argv[2]), source.name.split(".")[0])
