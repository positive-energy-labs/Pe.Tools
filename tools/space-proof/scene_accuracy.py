"""PSC1 decode, artifact census and the own-frame accuracy witness: pure, no Revit, no host.

Shared by run.py, admission_report.py and the offline selftest (python tools/space-proof/selftest.py).
"""
import json, math, struct


def decode_psc1(blob: bytes):
    if blob[:4] != b"PSC1":
        raise ValueError("not PSC1")
    n = struct.unpack("<i", blob[4:8])[0]
    return json.loads(blob[8:8 + n])


def census(meta):
    """Counts of what the artifact drew: representation x focus, and kept per source x category x representation."""
    by_rep, by_source = {}, {}
    for e in meta["elements"]:
        side = "focus" if e["focus"] else "context"
        by_rep.setdefault(e["representation"], {"focus": 0, "context": 0})[side] += 1
        h = e["handle"]
        key = f'{h["linkInstanceId"] if h["linkInstanceId"] is not None else "host"}|{h["category"]}|{e["representation"]}'
        by_source[key] = by_source.get(key, 0) + 1
    return {"byRepresentation": by_rep, "bySourceCategoryRepresentation": dict(sorted(by_source.items(), key=lambda kv: -kv[1]))}


def frame_items(meta):
    """Non-focus elements, in artifact order: the questions for the in-Revit frame pass."""
    return [e for e in meta["elements"] if not e["focus"]]


def _yaw(v):
    return math.degrees(math.atan2(v[1], v[0]))


def _angdiff(a, b, mod):
    d = abs(a - b) % mod
    return min(d, mod - d)


def _dot(a, b):
    return abs(sum(x * y for x, y in zip(a, b)))


def oriented_box_agrees(box, row):
    """An oriented-box element carries its element's own axes (step 3 contract: center, axisX/Y/Z, halfSize).
    Instance frame: every box axis lies along a distinct basis vector of the placed total transform (full 3D, roll included).
    Line frame: some box axis lies along the location line. None when the contract fields or the frame are absent."""
    ax = [box.get("axisX"), box.get("axisY"), box.get("axisZ")]
    v = row[6] if len(row) > 6 else []
    if any(a is None for a in ax):
        return None
    c = math.cos(math.radians(1))
    if row[1] == 1 and len(v) == 9:
        basis = [v[0:3], v[3:6], v[6:9]]
        used = set()
        for a in ax:
            hit = next((i for i, b in enumerate(basis) if i not in used and _dot(a, b) >= c), None)
            if hit is None:
                return False
            used.add(hit)
        return True
    if row[1] == 2 and len(v) == 9:
        return any(_dot(a, v[6:9]) >= c for a in ax)
    return None


def run_agrees(run, row, tol=0.02):
    """A straight run's endpoints are the location line's endpoints (host ft), in either order."""
    v = row[6] if len(row) > 6 else []
    if row[1] != 2 or len(v) != 9 or not run or "start" not in run:
        return None
    s, e = run["start"], run["end"]
    d = lambda p, q: max(abs(x - y) for x, y in zip(p, q))
    return (d(s, v[0:3]) <= tol and d(e, v[3:6]) <= tol) or (d(s, v[3:6]) <= tol and d(e, v[0:3]) <= tol)


def accuracy(meta, frames):
    """Share of non-focus elements drawn axis-aligned (box) while their own frame is rotated, read from `frames` rows."""
    items = frame_items(meta)
    rows = {r[0]: r for r in frames["rows"]}
    z = lambda: {"nonFocus": 0, "rotated": 0, "rotatedBoxes": 0, "unknownFrame": 0}
    out = {**z(), "tally": {}, "bySource": {}, "orientedBoxChecked": 0, "orientedBoxMismatch": 0, "runChecked": 0, "runMismatch": 0}
    kinds = {}
    for i, e in enumerate(items):
        r = rows.get(i, [i, 0, -1, 0, 0, 0, []])
        kind, rot, rep = r[1], r[2], e["representation"]
        src = str(e["handle"]["linkInstanceId"] if e["handle"]["linkInstanceId"] is not None else "host")
        bucket = out["bySource"].setdefault(src, z())
        kinds[kind] = kinds.get(kind, 0) + 1
        t = out["tally"].setdefault(rep, {"rotated": 0, "square": 0, "unknown": 0})
        t["rotated" if rot == 1 else "square" if rot == 0 else "unknown"] += 1
        box = e.get("orientedBox") if rep == "oriented-box" else None
        for b in (out, bucket):
            b["nonFocus"] += 1
            if rot == 1:
                b["rotated"] += 1
                b["rotatedBoxes"] += bool(box and box["frame"] == "bounds")
            elif rot == -1:
                b["unknownFrame"] += 1
        if box and box["frame"] == "symbol":
            ok = oriented_box_agrees(box, r)
            if ok is not None:
                out["orientedBoxChecked"] += 1
                out["orientedBoxMismatch"] += not ok
        if rep == "run":
            ok = run_agrees(e.get("run"), r)
            if ok is not None:
                out["runChecked"] += 1
                out["runMismatch"] += not ok
    share = lambda b: b["rotatedBoxes"] / b["rotated"] if b["rotated"] else None
    out["shareRotatedDrawnAxisAligned"] = share(out)
    for b in out["bySource"].values():
        b["shareRotatedDrawnAxisAligned"] = share(b)
    out["frameKinds"] = {"none": kinds.get(0, 0), "instance": kinds.get(1, 0), "line": kinds.get(2, 0), "curved": kinds.get(3, 0), "geometrySample": kinds.get(4, 0)}
    return out


def page_requests(ids, context):
    """The two calls the /ducts model picture makes with its default `halo` layer on (main `df45210a`): scene/picture/picture.tsx
    `captureRequest` (sorted ids, maxTriangles 3,000,000, radius = page `contextRadiusFt`, default 10 in host-contracts/agent
    routes/picture.ts; scene/host.ts's 15 is never used by the picture), then scene/picture/read.ts `useCapture` (focus first with
    padding 0 and `none`, context after focus arrives). The ids are the pinned members, not the page's members + stubs."""
    base = {"elementIds": ids, "maxTriangles": 3_000_000}
    return ({**base, "contextPaddingFt": 0, "focusOnly": True, "contextRepresentation": "none"},
            {**base, "contextPaddingFt": 10, "focusOnly": False, "contextRepresentation": context})
