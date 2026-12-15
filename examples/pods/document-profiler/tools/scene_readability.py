"""Score whether a PSC1 scene artifact can read as a building (MINED M8). Deterministic, stdlib only.

Usage: python -I tools/scene_readability.py <scene.bin> [<scene.bin> ...]
Scenes live in %LOCALAPPDATA%/Positive Energy/Pe.Tools/cache/space-scenes/. Format: ts/apps/web/src/scene/psc1.ts.
Prints one JSON report per file. Counts describe the artifact, not the model it came from.
"""
import collections
import json
import math
import struct
import sys

MAGIC = 0x31435350  # "PSC1" little-endian
# C# owns this contract (Scene.cs, SceneContracts.cs); scene-format-consumers.guard.test.ts keeps these in step.
FORMAT = "space-scene-v6"
REPRESENTATIONS = ("mesh", "oriented-box", "run")
FRAMES = ("bounds", "symbol", "triangles", "link")
# Frames that do not follow the element: world bounds, or a link's source bounds through the link transform.
# A square footprint in one of these is the signature of a rotated object drawn as an envelope (the 45 degree wing).
# symbol and triangles frames follow the element, so a square footprint there is a square thing.
ENVELOPE_FRAMES = ("bounds", "link")
EQUAL_XY_FT = 0.01
NOISE = (("center line", "MEP centre-line helper, not geometry"), ("centerline", "MEP centre-line helper, not geometry"),
         ("insulation", "insulation: a shell over a host"), ("lining", "lining: a shell inside a host"),
         (".dwg", "CAD import"), ("import", "CAD import"))


def load(path):
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 8 or struct.unpack_from("<I", data, 0)[0] != MAGIC:
        raise ValueError(f"{path}: not a PSC1 scene artifact")
    length = struct.unpack_from("<I", data, 4)[0]
    if 8 + length > len(data):
        raise ValueError(f"{path}: truncated metadata")
    meta = json.loads(data[8:8 + length])
    if meta.get("format") != FORMAT:
        raise ValueError(f"{path}: format {meta.get('format')!r}, scorer reads {FORMAT!r}")
    payload = len(data) - (8 + length + (-(8 + length)) % 4)
    if payload != 36 * meta["triangles"]:
        raise ValueError(f"{path}: {payload} payload bytes for {meta['triangles']} triangles")
    completeness, sources, gaps = meta.get("completeness"), meta.get("sources"), (meta.get("evidence") or {}).get("coverage")
    if not isinstance(completeness, dict) or not {"complete", "limitReason", "deferredCandidates", "acquisitionLimitedElements"} <= completeness.keys() \
            or not isinstance(sources, list) or not all(isinstance(s, dict) and "state" in s for s in sources) \
            or not isinstance(gaps, list) or not all(isinstance(g, dict) and {"reason", "count"} <= g.keys() for g in gaps):
        raise ValueError(f"{path}: completeness, sources or evidence.coverage metadata is missing or unreadable")
    for e in meta["elements"]:
        rep, box, run = e["representation"], e.get("orientedBox"), e.get("run")
        if rep not in REPRESENTATIONS or (rep == "run") != bool(run) or (rep == "oriented-box") != bool(box) \
                or (box and (box.get("frame") not in FRAMES or not all(vec3(box.get(k)) for k in ("axisX", "axisY", "axisZ", "halfSize")))) \
                or (run and not (vec3(run.get("start")) and vec3(run.get("end")))):
            raise ValueError(f"{path}: element {e['handle'].get('elementId')} has unreadable {rep!r} metadata")
    return meta


def vec3(v):
    return isinstance(v, list) and len(v) == 3 and all(isinstance(c, (int, float)) for c in v)


def dims(e):
    """Full box dimensions in the box's own frame: plan footprint first (the two most horizontal axes), then height."""
    b = e["orientedBox"]
    axes = sorted(range(3), key=lambda i: abs((b["axisX"], b["axisY"], b["axisZ"])[i][2]))
    return tuple(2 * b["halfSize"][i] for i in axes)


def rotated(e):
    b = e["orientedBox"]
    # ponytail: 1e-4 absorbs float32-scale axis noise (seen at 1.5e-5); a real tilt under 0.006 degrees reads as unrotated.
    return any(1e-4 < abs(c) < 1 - 1e-4 for axis in (b["axisX"], b["axisY"], b["axisZ"]) for c in axis)


def percentiles(values):
    if not values:
        return None
    s = sorted(values)
    return {f"p{q}": round(s[min(len(s) - 1, int(len(s) * q / 100))], 3) for q in (50, 90, 99)} | {"max": round(s[-1], 3)}


def noise_reason(category):
    name = (category or "").lower()
    return next((reason for key, reason in NOISE if key in name), None)


def score(meta):
    elements = meta["elements"]
    context = [e for e in elements if not e["focus"]]
    boxes = [e for e in context if e["representation"] == "oriented-box"]
    envelopes = [e for e in boxes if e["orientedBox"]["frame"] in ENVELOPE_FRAMES]
    square = [e for e in envelopes if abs(dims(e)[0] - dims(e)[1]) <= EQUAL_XY_FT]

    by_category = collections.defaultdict(collections.Counter)
    for e in context:
        by_category[e["handle"]["category"]][e["representation"]] += 1
    noise = {c: {"count": sum(r.values()), "reason": noise_reason(c)} for c, r in by_category.items() if noise_reason(c)}

    bins, lengths = collections.Counter(), collections.Counter()
    for e in elements:
        r = e.get("run")
        if not r:
            continue
        dx, dy = r["end"][0] - r["start"][0], r["end"][1] - r["start"][1]
        plan = math.hypot(dx, dy)
        if plan < 1e-3:
            continue  # vertical run: no bearing
        b = int((math.degrees(math.atan2(dy, dx)) % 90) // 5) * 5
        bins[b] += 1
        lengths[b] += plan
    bearing_total = sum(bins.values())
    off_axis = sum(n for b, n in bins.items() if b not in (0, 85)) / bearing_total if bearing_total else 0.0

    square_share = len(square) / len(envelopes) if envelopes else 0.0
    completeness = meta["completeness"]
    noise_count = sum(v["count"] for v in noise.values())
    noise_share = noise_count / len(context) if context else 0.0
    issues = []
    if square_share > 0.2:
        issues.append(f"{100 * square_share:.0f}% of envelope boxes are square in plan (rotated objects as envelopes, or truly square things: see equalXYByCategory)")
    if noise_share > 0.1:
        issues.append(f"{100 * noise_share:.0f}% of context is centre lines, insulation or CAD")
    if off_axis > 0.1 and envelopes:
        issues.append(f"{100 * off_axis:.0f}% of runs are off the 0/90 frame while context boxes are envelopes")
    # Coverage is what the scene could not see; visual flags are how what it saw reads. Neither stands in for the other.
    # Approximate stands are drawn and do not make a scene partial (Scene.cs SceneCompleteness).
    gaps = collections.Counter()
    for g in meta["evidence"]["coverage"]:
        if g["reason"] != "approximate":
            gaps[g["reason"]] += g["count"]
    # evidence "deferred" counts elements whose geometry read was put off; completeness deferredCandidates counts skipped candidates.
    partial = [f"{n} {reason}" + (" geometry reads" if reason == "deferred" else "") for reason, n in sorted(gaps.items())]
    if completeness["limitReason"]:
        partial.append(f"context cut by {completeness['limitReason']}: {completeness['acquisitionLimitedElements']} elements limited, {completeness['deferredCandidates']} candidates deferred")
    if not completeness["complete"] and not partial:
        partial.append("scene says incomplete with no gap or limit named")
    coverage = ("partial: " + "; ".join(partial)) if partial else "complete"
    clean = "no readability flag raised on partial evidence (see coverage; not proof it reads)" if partial else "no readability flag raised (not proof it reads)"
    verdict = ("suspect: " + "; ".join(issues)) if issues else clean

    return {
        "format": meta.get("format"), "phase": meta.get("phase"),
        "elements": len(elements), "focus": len(elements) - len(context), "context": len(context),
        "contextBoxes": len(boxes), "boxesByFrame": dict(sorted(collections.Counter(e["orientedBox"]["frame"] for e in boxes).items())),
        "rotatedBoxes": sum(map(rotated, boxes)), "envelopeBoxes": len(envelopes),
        "equalXYBoxes": len(square), "equalXYShare": round(square_share, 4),
        "equalXYByCategory": dict(collections.Counter(e["handle"]["category"] for e in square).most_common(10)),
        "boxMaxExtentFt": percentiles([max(dims(e)) for e in boxes]),
        "boxVolumeFt3": percentiles([math.prod(dims(e)) for e in boxes]),
        "contextByCategory": {c: dict(sorted(r.items())) for c, r in sorted(by_category.items())},
        "contextByRepresentation": dict(sorted(collections.Counter(e["representation"] for e in context).items())),
        "noise": dict(sorted(noise.items())), "noiseShare": round(noise_share, 4),
        "runBearingMod90": [{"fromDegrees": b, "count": bins[b], "planLengthFt": round(lengths[b], 1)} for b in sorted(bins)],
        "offAxisRunShare": round(off_axis, 4),
        "completeness": completeness, "unreadSources": sum(s["state"] != "loaded" for s in meta["sources"]),
        "coverageGaps": dict(sorted(gaps.items())), "coverage": coverage, "verdict": verdict,
    }


def main(argv):
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    failed = 0
    for path in argv:
        try:
            print(json.dumps({"path": path} | score(load(path)), indent=2))
        except ValueError as e:
            print(json.dumps({"path": path, "error": str(e)}, indent=2))
            failed = 1
    return failed


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
