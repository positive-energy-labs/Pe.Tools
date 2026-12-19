"""J0 · establish the comparison. Judge a drive from its saved artifacts, never from an exit code.

    python tools/space-proof/j0_check.py plan <model> [run]           print the next drive's witness-first commands
    python tools/space-proof/j0_check.py stamp <run> dispatched        first line of the job: ev/j0-stamps.jsonl
    python tools/space-proof/j0_check.py witness <run> <model> [system]  native witness -> ev/j0-witness.json (Walden: no system -> roster)
    python tools/space-proof/j0_check.py pea <run>                     Pea's space-rows answer around the witness -> ev/j0-pea.json
    python tools/space-proof/j0_check.py check <run|dir> <model>       verdict -> ev/j0-verdict.json; exit 0 only on PASS
    python tools/space-proof/j0_check.py selftest                      deterministic negatives (row T0-space-proof-neg)

Models and witness slots: j0.json. The witness is a physical HOST duct of the system, chosen natively by a rule
before any product output (Chromium's hover names only captured host members; a linked element carries no element id).
Links are judged as placements: Chadds' Global IFC loaded, Cleremont's rotated RVT placements, Walden's missing links
disclosed. The checker reads run.json, ev/commands.jsonl, ev/j0-stamps.jsonl, ev/doc-open-0.json, ev/j0-witness.json,
ev/picture/*-pictures.json, ev/j0-pea.json, ev/teardown.json and any guard*.jsonl.
"""

from __future__ import annotations

import datetime
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
CHECKOUT = HERE.parents[1]
SPEC = json.loads((HERE / "j0.json").read_text(encoding="utf8"))
PEA_CWD = CHECKOUT / "ts" / "apps" / "pea"
PEA_ARGV = ["node", "--import", "jiti/register", "src/main.ts"]
# Retired routes: `ducts.snapshot` split into `.roster`/`.walk` (ADR 0028) and run.py still calls it.
RETIRED = re.compile(r"(?<![\w.])ducts\.snapshot(?![\w.])|space-proof[\\/]+run\.py")
STEP_COUNTERS = ("ms", "settledMs", "network.count", "network.pictureCount", "network.sceneRecaptures",
                 "network.artifactRefetches", "network.ductsRereads", "network.aborted", "last.frame")
PEA_COUNTERS = ("searched.candidates", "searched.examined", "searched.skipped", "ms", "evidence.sources")
TIMING = ("dispatchMs", "startupMs", "modelOpenMs", "workMs")


def utc() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def ms_between(a: str | None, b: str | None) -> float | None:
    try:
        return (datetime.datetime.fromisoformat(b) - datetime.datetime.fromisoformat(a)).total_seconds() * 1000  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def dig(obj: Any, path: str) -> Any:
    for key in path.split("."):
        if not isinstance(obj, dict) or key not in obj:
            return None
        obj = obj[key]
    return obj


def finite(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def center(box: Any) -> list[float] | None:
    if isinstance(box, dict):
        box = [box.get(k) for k in ("minX", "minY", "minZ", "maxX", "maxY", "maxZ")]
    if not isinstance(box, list) or len(box) != 6 or not all(finite(v) for v in box):
        return None
    if any(box[i] > box[i + 3] for i in range(3)):
        return None
    return [(box[i] + box[i + 3]) / 2 for i in range(3)]


def refusals(obj: Any, where: str) -> list[str]:
    """Refusal or problem payloads anywhere in a saved body, including JSON strings the recorder kept."""
    found: list[str] = []
    if isinstance(obj, str) and obj[:1] in "{[":
        try:
            obj = json.loads(obj)
        except json.JSONDecodeError:
            return found
    if isinstance(obj, dict):
        if obj.get("kind") == "refused" or obj.get("outcome") == "refused" or obj.get("refusal") is not None:
            found.append(f"{where}: refused ({obj.get('code') or obj.get('reason') or obj.get('refusal')})")
        if {"type", "title"} <= obj.keys() and finite(obj.get("status")) and obj["status"] >= 400:
            found.append(f"{where}: problem payload {obj['status']} {obj['title']}")
        for k, v in obj.items():
            found += refusals(v, f"{where}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            found += refusals(v, f"{where}[{i}]")
    return found


def hit_ids(hit: str) -> list[int]:
    """picture-network.ts hitIds: `data-revit-ids` ("1,2") or `data-revit-refs` JSON; a null elementId names nothing."""
    if re.fullmatch(r"\d+(,\d+)*", hit):
        return [int(x) for x in hit.split(",")]
    try:
        refs = json.loads(hit)
    except json.JSONDecodeError:
        return []
    return [r["elementId"] for r in refs if isinstance(r, dict) and isinstance(r.get("elementId"), int)] if isinstance(refs, list) else []


def rotated(to_host: Any) -> bool | None:
    """Column-major 4x4 (SpaceWorld.Matrix): basis X, Y, Z in [0:3], [4:7], [8:11]."""
    if not isinstance(to_host, list) or len(to_host) != 16 or not all(finite(v) for v in to_host):
        return None
    square = math.cos(0.5 * math.pi / 180)
    return not all(max(abs(v) for v in to_host[i:i + 3]) >= square for i in (0, 4, 8))


def load(root: Path, rel: str, problems: list[str]) -> Any:
    path = root / rel
    try:
        body = json.loads(path.read_text(encoding="utf8"))
    except (OSError, json.JSONDecodeError) as error:
        problems.append(f"missing or unreadable body: {rel} ({type(error).__name__})")
        return None
    if body in (None, {}, []):
        problems.append(f"empty body: {rel}")
        return None
    return body


def jsonl(root: Path, rel: str, problems: list[str]) -> list[dict]:
    try:
        return [json.loads(line) for line in (root / rel).read_text(encoding="utf8").splitlines() if line.strip()]
    except (OSError, json.JSONDecodeError) as error:
        problems.append(f"missing or unreadable record: {rel} ({type(error).__name__})")
        return []


def has_seq(argv: list[str], *words: str) -> bool:
    return any(argv[i:i + len(words)] == list(words) for i in range(len(argv)))


def check(root: Path, model: str) -> dict[str, Any]:
    spec = SPEC["models"][model]
    tol = SPEC["tolerance"]["centerFt"]
    p: list[str] = []
    run = load(root, "run.json", p) or {}
    doc_key = dig(load(root, "ev/doc-open-0.json", p), "result.document.key")
    if not isinstance(doc_key, str) or not doc_key:
        p.append("doc-open-0: no document key in the response body")
    commands = jsonl(root, "ev/commands.jsonl", p)
    stamps = {s.get("phase"): s.get("utc") for s in jsonl(root, "ev/j0-stamps.jsonl", p)}
    wfile = load(root, "ev/j0-witness.json", p) or {}
    pea = load(root, "ev/j0-pea.json", p) or {}
    pictures = sorted((root / "ev" / "picture").glob("*-pictures.json"))
    if len(pictures) != 1:
        p.append(f"expected one picture receipt under ev/picture, found {len(pictures)}")
    pic = load(root, str(pictures[0].relative_to(root)), p) if len(pictures) == 1 else None
    pic = pic or {}
    teardown = load(root, "ev/teardown.json", p) or {}

    # 1. Actual bodies: no refusal or problem anywhere, whatever the process exit said.
    for name, body in (("witness", wfile.get("response")), ("pea", pea.get("response")), ("picture", pic)):
        p += refusals(body, name)
    if dig(wfile, "response.status") != "Succeeded":
        p.append(f"witness: script status {dig(wfile, 'response.status')!r}, not Succeeded")
    if dig(pea, "response.kind") != "executed" or dig(pea, "response.result.kind") != "immediate":
        p.append(f"pea: answer kind {dig(pea, 'response.kind')!r}/{dig(pea, 'response.result.kind')!r}, not executed/immediate")
    data = dig(pea, "response.result.data") or {}
    w = wfile.get("witness") or {}
    wid = w.get("elementId")

    # 2. Same model, same document, same system: no swapped scene.
    copies = run.get("modelCopies") or []
    if len(run.get("docs") or []) != 1 or not copies or not all(
            fnmatch.fnmatch(Path(str(m.get("source", "")).replace("\\", "/")).name, spec["model"]) for m in copies):
        p.append(f"run model is not {spec['model']}: {[m.get('source') for m in copies]}")
    workload = pic.get("workload") or {}
    if dig(workload, "target.key") != doc_key:
        p.append(f"swapped scene: picture target {dig(workload, 'target.key')!r} is not the opened document {doc_key!r}")
    systems = {workload.get("system"), workload.get("other")} - {None}
    if spec["system"] and workload.get("system") != spec["system"] or spec["other"] and workload.get("other") != spec["other"]:
        p.append(f"swapped scene: picture workload {workload.get('system')!r}/{workload.get('other')!r} is not {spec['system']!r}/{spec['other']!r}")
    if w.get("system") != workload.get("system"):
        p.append(f"swapped scene: witness system {w.get('system')!r} is not the picture's {workload.get('system')!r}")
    steps = pic.get("steps") or []
    calls = [c for s in steps for c in (dig(s, "network.requests") or [])]
    for s in steps:
        step_calls = dig(s, "network.requests") or []
        succeeded_ops = {c.get("operation") for c in step_calls if not c.get("error") and c.get("operation")}
        for c in step_calls:
            if c.get("document") is not None and c["document"] != doc_key:
                p.append(f"swapped scene: {c.get('operation')} call {c.get('requestId')} read document {c['document']!r}")
            if c.get("system") is not None and c["system"] not in systems:
                p.append(f"swapped scene: {c.get('operation')} call {c.get('requestId')} read system {c['system']!r}")
            for source in c.get("sources") or []:
                host = dig(source, "placement.hostDocumentKey")
                if host is not None and host != doc_key:
                    p.append(f"swapped scene: artifact {c.get('requestId')} belongs to document {host!r}")
            if c.get("error"):
                # switch/return deliberately narrow radius 12->10 or clear systems mid-flight,
                # aborting the superseded request before a replacement of the same op completes.
                superseded_abort = (
                    s.get("name") in ("switch", "return")
                    and c["error"] == "net::ERR_ABORTED"
                    and c.get("operation") in succeeded_ops
                )
                if not superseded_abort:
                    p.append(f"picture call {c.get('requestId')} {c.get('operation')} failed: {c['error']}")
    if dig(data, "evidence.documentKey") != doc_key or dig(data, "evidence.frame") != "host-internal-ft":
        p.append(f"swapped scene: Pea answered document {dig(data, 'evidence.documentKey')!r} in frame {dig(data, 'evidence.frame')!r}")

    # 3. Old routes: nothing retired in the recorded calls or commands.
    for c in calls:
        hit = RETIRED.search(" ".join(str(c.get(k) or "") for k in ("operation", "url", "body")))
        if hit:
            p.append(f"old route: picture call {c.get('requestId')} used {hit.group(0)}")
    for r in commands:
        hit = RETIRED.search(" ".join(map(str, r.get("argv") or [])))
        if hit:
            p.append(f"old route: command {' '.join(map(str, r.get('argv') or []))[:120]} used {hit.group(0)}")

    # 4. Witness first, and physical.
    first_product = min(filter(None, [pic.get("startedUtc"), pea.get("startedUtc")]), default=None)
    if not wfile.get("endedUtc") or not first_product or (ms_between(wfile["endedUtc"], first_product) or -1) < 0:
        p.append(f"witness was not chosen before product output (witness ended {wfile.get('endedUtc')}, product began {first_product})")
    if not (isinstance(wid, int) and wid > 0 and w.get("linkUniqueId") is None and w.get("categoryType") == "Model"
            and w.get("isType") is False and w.get("viewSpecific") is False and w.get("hasSolid") is True and center(w.get("box"))):
        p.append(f"witness is not a physical host model element with a box: {json.dumps({k: w.get(k) for k in ('elementId', 'category', 'categoryType', 'elementClass', 'viewSpecific', 'hasSolid', 'box')})}")
    if not (w.get("memberOfSystem") is True and w.get("systemOfElement") == w.get("system")):
        p.append(f"swapped scene: witness {wid} is not a member of {w.get('system')!r} natively (it reads {w.get('systemOfElement')!r})")

    # 5. Chromium picked that element: a member hit, never an issue marker, with a resolvable scene row.
    pick = next((s for s in steps if s.get("name") == "pick"), None)
    chromium = None
    if pic.get("witness") != wid:
        p.append(f"picture ran for witness {pic.get('witness')!r}, not {wid!r} (set PICTURE_WITNESS)")
    if not pick:
        p.append("no pick step in the picture receipt")
    else:
        action = pick.get("action") if isinstance(pick.get("action"), dict) else {}
        hit = hit_ids(str(action.get("hit") or ""))
        if action.get("kind") == "issue-marker" or action.get("issue") or pick.get("failure"):
            p.append(f"pick hit an issue marker or failed, not a physical element: {action.get('issue') or pick.get('failure')}")
        if wid not in hit:
            p.append(f"pick hit {action.get('hit')!r}, which does not name witness {wid}")
        readout = dig(pick, "last.picked") or {}
        named = [readout.get("loss")] + str(readout.get("members") or "").split(",")
        if str(wid) not in named or "NaN" in json.dumps(readout):
            p.append(f"Chromium readout names {readout.get('loss') or readout.get('members')!r}, not witness {wid}")
        rows = [r for r in pick.get("subject") or [] if dig(r, "handle.elementId") == wid]
        chromium = rows[0] if rows else None
        if not chromium or dig(chromium, "handle.linkInstanceId") is not None or not center(chromium.get("bounds")):
            p.append(f"pick has no resolvable host scene row (element id + bounds) for witness {wid}: {pick.get('subject')!r}")

    # 6. Pea named the same element from the same source at the same place.
    ids, src, boxes = data.get("elementId") or [], data.get("source") or [], data.get("box") or []
    sources = dig(data, "evidence.sources") or []
    pea_rows = [boxes[6 * i:6 * i + 6] for i, e in enumerate(ids) if e == wid and i < len(src)
                and 0 <= src[i] < len(sources) and dig(sources[src[i]], "placement.linkUniqueId") == w.get("linkUniqueId")]
    if len(pea_rows) != 1 or not center(pea_rows[0]):
        p.append(f"Pea's space-rows names witness {wid} from source {w.get('linkUniqueId') or 'host'} {len(pea_rows)} times, not once with a box")
    native = center(w.get("box"))
    pairs = {"chromium-native": (center(chromium.get("bounds")) if chromium else None, native),
             "pea-native": (center(pea_rows[0]) if len(pea_rows) == 1 else None, native),
             "chromium-pea": (center(chromium.get("bounds")) if chromium else None, center(pea_rows[0]) if len(pea_rows) == 1 else None)}
    offsets = {}
    for name, (a, b) in pairs.items():
        if a and b:
            offsets[name] = round(math.dist(a, b), 4)
            if offsets[name] > tol:
                p.append(f"coordinates disagree ({name}): centres {offsets[name]} ft apart, tolerance {tol} ft (host internal feet)")

    # 7. Placements: what the model is for.
    natives = w.get("placements") or []
    by_uid = {dig(s, "placement.linkUniqueId"): s for s in sources}
    expect = spec["placements"]
    for uid in expect.get("requireLoaded", []):
        n = next((x for x in natives if x.get("linkUniqueId") == uid), {})
        if not n.get("loaded") or str(by_uid.get(uid, {}).get("availability", "")).lower() != "loaded":
            p.append(f"required placement {uid}: native loaded={n.get('loaded')!r}, Pea availability={by_uid.get(uid, {}).get('availability')!r}")
    loaded = [x for x in natives if x.get("loaded")]
    if len(natives) < expect.get("minLinks", 0) or sum(bool(x.get("rotated")) for x in loaded) < expect.get("minRotated", 0):
        p.append(f"native placements {len(natives)} ({sum(bool(x.get('rotated')) for x in loaded)} rotated) below {expect}")
    for x in loaded:
        product = rotated(by_uid.get(x.get("linkUniqueId"), {}).get("toHost"))
        if product is None or product != bool(x.get("rotated")):
            p.append(f"placement {x.get('linkUniqueId')}: native rotated={x.get('rotated')!r}, Pea transform rotated={product!r}")
    unloaded = [x for x in natives if not x.get("loaded")]
    if len(unloaded) < expect.get("minUnloaded", 0):
        p.append(f"expected incomplete coverage (>= {expect['minUnloaded']} unloaded links), native census found {len(unloaded)}")
    gaps = {dig(g, "placement.linkUniqueId") for g in dig(data, "evidence.coverage") or []}
    for x in unloaded:
        disclosed = str(by_uid.get(x["linkUniqueId"], {}).get("availability", "loaded")).lower() != "loaded" or x["linkUniqueId"] in gaps
        if not disclosed:
            p.append(f"missing link {x['linkUniqueId']} ({x.get('name')}) is not disclosed by Pea's coverage")

    # 8. Counters, progress and timing splits.
    for s in steps:
        for path in STEP_COUNTERS:
            if dig(s, path) is None:
                p.append(f"missing counter: step {s.get('name')} {path}")
    for path in PEA_COUNTERS:
        if dig(data, path) is None:
            p.append(f"missing counter: Pea {path}")
    p += progress(steps)
    timing = timings(commands, stamps, wfile, pic, pea)
    for field in TIMING:
        if not finite(timing.get(field)) or timing[field] < 0:
            p.append(f"missing timing split: {field} (a total alone is not a measurement)")

    # 9. Helpers stopped and the session torn down, last.
    if not teardown:
        p.append("leftover helper: no teardown receipt")
    else:
        if not set(run.get("sessions") or ["?"]) <= set(teardown.get("sessionsStopped") or []):
            p.append(f"leftover helper: sessions {run.get('sessions')} not all stopped ({teardown.get('sessionsStopped')})")
        for key in ("newRevit", "livePids", "listeners", "residue"):
            if teardown.get(key):
                p.append(f"leftover helper: teardown {key} {teardown[key]}")
        if teardown.get("hostAlive") or teardown.get("privateHomeExists"):
            p.append("leftover helper: host alive or private home kept after teardown")
    if not commands or "teardown" not in commands[-1].get("argv", []):
        p.append("teardown was not the last recorded command")
    for guard in sorted(root.rglob("guard*.jsonl")):
        last = (jsonl(root, str(guard.relative_to(root)), p) or [{}])[-1]
        if last.get("event") not in ("gone", "stop-session"):
            p.append(f"leftover helper: {guard.name} never recorded its exit (last {last.get('event') or 'sample'})")

    return {"model": model, "verdict": "REJECT" if p else "PASS", "problems": p, "timing": timing, "offsetsFt": offsets,
            "toleranceFt": tol, "witness": wid}


def progress(steps: list[dict]) -> list[str]:
    """A later step never loses what an earlier one held: the page frame counter only grows after the first
    navigation, a system's focus never shrinks, and a wider reach never acquires fewer scene elements."""
    p: list[str] = []
    frames = [dig(s, "last.frame") for s in steps]
    for i in range(1, len(steps)):
        if finite(frames[i]) and finite(frames[i - 1]) and frames[i] < frames[i - 1]:
            p.append(f"progress regressed: step {steps[i].get('name')} frame {frames[i - 1]} -> {frames[i]}")
    held: dict[tuple, dict] = {}
    for s in steps:
        scene = next((body for c in reversed(dig(s, "network.requests") or [])
                      if c.get("operation") in ("revit.detail.space-scene", "space.query") and c.get("response")
                      for body in (json.loads(c["response"]),) if body.get("focus") is not None), None)
        if not scene:
            continue
        key = s.get("system")
        prior = held.get(key)
        if prior and scene.get("focus", 0) < prior.get("focus", 0):
            p.append(f"progress regressed: {key} focus {prior['focus']} -> {scene.get('focus')} at {s.get('name')}")
        if prior and s.get("name") == "radius" and scene.get("elements", 0) < prior.get("elements", 0):
            p.append(f"acquired set shrank: {key} elements {prior['elements']} -> {scene.get('elements')} at radius")
        held[key] = scene
    return p


def timings(commands: list[dict], stamps: dict, wfile: dict, pic: dict, pea: dict) -> dict[str, Any]:
    def span(*words: str, exclude: str = "--plan") -> float | None:
        r = next((r for r in commands if has_seq(r.get("argv") or [], *words) and exclude not in (r.get("argv") or [])), None)
        return ms_between(r.get("start"), r.get("end")) if r else None
    setup = next((r for r in commands if "setup" in (r.get("argv") or [])), {})
    settled = [dig(s, "settledMs") for s in pic.get("steps") or []]
    picture_ms = sum(settled) if settled and all(finite(v) for v in settled) else None
    pea_ms = ms_between(pea.get("startedUtc"), pea.get("endedUtc"))
    return {"dispatchMs": ms_between(stamps.get("dispatched"), setup.get("start")),
            "startupMs": span("session", "start"), "modelOpenMs": span("doc", "open"),
            "witnessMs": ms_between(wfile.get("startedUtc"), wfile.get("endedUtc")),
            "workMs": picture_ms + pea_ms if picture_ms is not None and pea_ms is not None else None,
            "pictureSettledMs": picture_ms, "peaWallMs": pea_ms, "peaNativeMs": dig(pea, "response.result.data.ms")}


# ── Live verbs (windows-desk) ───────────────────────────────────────────────────────────────────


def accept(run: str) -> Path:
    return CHECKOUT / ".artifacts" / "accept" / run


def needs(argv: list[str]) -> int:
    print("NEEDS " + json.dumps({"capability": "windows-desk", "ref": "HEAD", "argv": argv}), flush=True)
    return 5


def pea_call(run: str, args: list[str]) -> dict[str, Any]:
    from j6_acquire import parse_last_json  # noqa: PLC0415  (pure helper; j6_acquire has no import side effects)
    argv = [sys.executable, str(CHECKOUT / "tools" / "acceptance.py"), "run", run, "--", *PEA_ARGV, *args]
    started = utc()
    r = subprocess.run(argv, cwd=PEA_CWD, capture_output=True, text=True, timeout=900, check=False)
    return {"argv": argv, "exitCode": r.returncode, "startedUtc": started, "endedUtc": utc(),
            "response": parse_last_json(r.stdout), "stdoutTail": r.stdout[-1500:], "stderrTail": r.stderr[-1500:]}


def witness(run: str, model: str, system: str | None) -> int:
    if os.name != "nt":
        return needs(["python", "tools/space-proof/j0_check.py", "witness", run, model, *([system] if system else [])])
    root = accept(run)
    key = json.loads((root / "ev" / "doc-open-0.json").read_text(encoding="utf8"))["result"]["document"]["key"]
    system = system or SPEC["models"][model]["system"] or ""
    pinned = SPEC["models"][model]["witness"]["elementId"] or 0
    script = root / "ev" / "j0-witness.cs"
    script.write_text((HERE / "j0-witness.cs.template").read_text(encoding="utf8")
                      .replace("__SYSTEM__", system.replace('"', '""')).replace("__PINNED__", str(int(pinned))), encoding="utf8")
    out = pea_call(run, ["script", "execute", "--file", str(script), "--permission-mode", "NoTransaction",
                         "--document-key", key, "--json"])
    data = dig(out, "response.data")
    out["witness"] = json.loads(data) if isinstance(data, str) else data
    target = root / "ev" / ("j0-witness.json" if system else "j0-roster.json")
    target.write_text(json.dumps(out, indent=1), encoding="utf8")
    print(json.dumps(out["witness"], indent=1)[:3000])
    return 0 if dig(out, "response.status") == "Succeeded" else 1


def pea(run: str) -> int:
    if os.name != "nt":
        return needs(["python", "tools/space-proof/j0_check.py", "pea", run])
    root = accept(run)
    key = json.loads((root / "ev" / "doc-open-0.json").read_text(encoding="utf8"))["result"]["document"]["key"]
    box = json.loads((root / "ev" / "j0-witness.json").read_text(encoding="utf8"))["witness"]["box"]
    # No filter: every source partition is touched, so evidence.sources[i] is row source i (View.Rows, SpaceWorld).
    request = {"region": {"kind": "box", "box": [*(v - 1 for v in box[:3]), *(v + 1 for v in box[3:])]}}
    (root / "ev" / "j0-pea-request.json").write_text(json.dumps(request), encoding="utf8")
    out = pea_call(run, ["host", "call", "--key", "revit.detail.space-rows", "--document-key", key,
                         "--request-file", str(root / "ev" / "j0-pea-request.json")])
    out["request"] = request
    (root / "ev" / "j0-pea.json").write_text(json.dumps(out, indent=1), encoding="utf8")
    print(f"pea exit {out['exitCode']}, kind {dig(out, 'response.kind')!r}, {len(dig(out, 'response.result.data.elementId') or [])} rows")
    return 0


def stamp(run: str, phase: str) -> int:
    ev = accept(run) / "ev"
    ev.mkdir(parents=True, exist_ok=True)  # acceptance setup accepts a run folder holding only ev/
    with (ev / "j0-stamps.jsonl").open("a", encoding="utf8") as f:
        f.write(json.dumps({"phase": phase, "utc": utc()}) + "\n")
    return 0


def plan(model: str, run: str | None) -> int:
    spec = SPEC["models"][model]
    run = run or f"j0-{model[:2]}-{datetime.datetime.now(datetime.timezone.utc):%m%dT%H%M}"
    path = '"$walden"' if model == "walden" else f'"$models/{spec["model"]}"'
    first = f'"{spec["system"]}"' if spec["system"] else '"$first"'
    second = f'"{spec["other"]}"' if spec["other"] else '"$second"'
    expect = {"chadds": "require Global IFC a3643175-9ff5-4f73-baca-db291ec038b8-00906e89 loaded natively and in Pea's sources.",
              "cleremont": "require >= 6 link placements, >= 4 rotated, and Pea's transforms agreeing on which.",
              "walden": "expect incomplete coverage: every natively unloaded link disclosed by Pea."}[model]
    roster = ("" if spec["system"] else
              f"  python tools/space-proof/j0_check.py witness {run} walden   # native roster only -> ev/j0-roster.json\n"
              f"  $roster = (Get-Content .artifacts/accept/{run}/ev/j0-roster.json | ConvertFrom-Json).witness.roster\n"
              f"  $first = $roster[0].name; $second = $roster[1].name   # the two most populated duct systems, natively\n")
    print(f"""# J0 {model}: {expect}
# PowerShell, verification checkout, clean tree, no Revit running. $models is the main checkout's
# .artifacts/revit/detached; $walden is the absolute Walden 2192 .rvt path. One model per job.
# Witness first: the native witness names the subject before Chromium or Pea answers anything.
# PowerShell 7.3+: a failing step jumps to finally, so teardown always runs, then `check` judges what was saved.
$ErrorActionPreference = "Stop"; $PSNativeCommandUseErrorActionPreference = $true
python tools/space-proof/j0_check.py stamp {run} dispatched
try {{
  python tools/acceptance.py setup {run} {spec["setup"]} --model {path}
{roster}  python tools/space-proof/j0_check.py witness {run} {model} {first if spec["system"] else '"$first"'}
  $env:PICTURE_WITNESS = (Get-Content .artifacts/accept/{run}/ev/j0-witness.json | ConvertFrom-Json).witness.elementId
  python tools/acceptance.py run {run} -- node tools/space-proof/picture.ts journey {run} {first} {second}
  python tools/space-proof/j0_check.py pea {run}
}} finally {{
  Remove-Item Env:PICTURE_WITNESS -ErrorAction SilentlyContinue
  python tools/acceptance.py teardown {run}
  python tools/space-proof/j0_check.py check {run} {model}   # the verdict, from saved artifacts only
}}""")
    return 0


# ── Deterministic negatives (row T0-space-proof-neg): pure files, no Revit, no mocks ─────────────


def good_run(root: Path) -> None:
    """A synthetic Chadds run that passes. Every negative starts from a fresh copy of it."""
    ifc = "a3643175-9ff5-4f73-baca-db291ec038b8-00906e89"
    t = lambda s: f"2026-12-17T10:{s // 60:02d}:{s % 60:02d}+00:00"  # noqa: E731
    box = [10.0, 20.0, 9.0, 30.0, 21.0, 10.0]
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    turned = [0.7071, 0.7071, 0, 0, -0.7071, 0.7071, 0, 0, 0, 0, 1, 0, 5, 5, 0, 1]
    files: dict[str, Any] = {
        "run.json": {"sessions": ["acc-j0"], "docs": ["C:/tmp/copy.rvt"], "web": "http://127.0.0.1:9/",
                     "modelCopies": [{"source": "C:/m/MEP_Chadds_Clone_Aug_11_R25_local_20261028.rvt", "copy": "C:/tmp/copy.rvt"}]},
        "ev/doc-open-0.json": {"ok": True, "result": {"document": {"key": "doc-chadds", "openId": "o1"}}},
        "ev/j0-witness.json": {"startedUtc": t(60), "endedUtc": t(70), "exitCode": 0,
                               "response": {"status": "Succeeded", "data": "…"},
                               "witness": {"system": "SA 7", "elementId": 4242, "uniqueId": "u-4242", "linkUniqueId": None,
                                           "category": "Ducts", "categoryType": "Model", "elementClass": "Duct", "isType": False,
                                           "viewSpecific": False, "hasSolid": True, "memberOfSystem": True, "systemOfElement": "SA 7",
                                           "box": box, "location": [10, 20.5, 9.5, 30, 20.5, 9.5],
                                           "placements": [{"linkUniqueId": ifc, "name": "Global IFC", "loaded": True, "rotated": True},
                                                          {"linkUniqueId": "arch", "name": "Arch", "loaded": True, "rotated": False}]}},
        "ev/j0-pea.json": {"startedUtc": t(200), "endedUtc": t(204), "exitCode": 0,
                           "request": {"region": {"kind": "box", "box": [9, 19, 8, 31, 22, 11]}},
                           "response": {"kind": "executed", "result": {"kind": "immediate", "data": {
                               "evidence": {"documentKey": "doc-chadds", "frame": "host-internal-ft", "coverage": [],
                                            "sources": [{"placement": {"hostDocumentKey": "doc-chadds", "linkUniqueId": None}, "toHost": identity, "availability": "loaded"},
                                                        {"placement": {"hostDocumentKey": "doc-chadds", "linkUniqueId": ifc}, "toHost": turned, "availability": "loaded"},
                                                        {"placement": {"hostDocumentKey": "doc-chadds", "linkUniqueId": "arch"}, "toHost": identity, "availability": "loaded"}]},
                               "searched": {"docs": 3, "categories": 2, "candidates": 40, "examined": 12, "skipped": 28},
                               "source": [1, 0], "elementId": [4242, 4242], "box": [0, 0, 0, 1, 1, 1, *[v + 0.02 for v in box]], "ms": 812.5}}}},
        "ev/teardown.json": {"run": "j0", "sessionsStopped": ["acc-j0"], "hostAlive": False, "newRevit": [], "residue": [],
                             "livePids": [], "listeners": [], "privateHomeExists": False},
    }
    scene = lambda focus, elements: {"requestId": f"s{focus}-{elements}", "operation": "revit.detail.space-scene", "document": "doc-chadds",  # noqa: E731
                                     "url": "http://127.0.0.1:9/call", "body": '{"key":"revit.detail.space-scene"}',
                                     "response": json.dumps({"elements": elements, "focus": focus, "completeness": {"complete": True}})}
    net = lambda *calls: {"count": len(calls), "pictureCount": len(calls), "sceneRecaptures": [], "artifactRefetches": [],  # noqa: E731
                          "ductsRereads": [], "aborted": [], "duplicates": [], "inFlight": [], "requests": list(calls)}
    ducts = {"requestId": "d1", "operation": "ducts.network", "document": "doc-chadds", "system": "SA 7",
             "url": "http://127.0.0.1:9/reads/value", "body": '{"read":"ducts.network"}', "response": "{}"}
    artifact = {"requestId": "a1", "operation": "artifact", "url": "http://127.0.0.1:9/space/scenes/ab/artifact", "body": "",
                "sources": [{"placement": {"hostDocumentKey": "doc-chadds", "linkUniqueId": ifc}, "state": "loaded"}]}
    step = lambda name, frame, *calls, **kw: {"name": name, "system": "SA 7", "action": name, "ms": 900, "settledMs": 800,  # noqa: E731
                                              "last": {"frame": frame, "picked": None}, "network": net(*calls), **kw}
    files["ev/picture/SA_7-pictures.json"] = {
        "workload": {"target": {"kind": "document", "key": "doc-chadds"}, "system": "SA 7", "other": "EX 7",
                     "steps": ["overview", "detailed", "radius", "pick"]},
        "witness": 4242, "startedUtc": t(100), "complete": True,
        "steps": [step("overview", 10, ducts, scene(30, 900), artifact), step("detailed", 40, scene(30, 2000)),
                  step("radius", 60, scene(30, 2600)),
                  step("pick", 80, action={"px": 1, "py": 2, "hit": '[{"elementId":4242,"uniqueId":"u-4242"}]', "probes": 7},
                       subject=[{"artifact": "ab", "handle": {"elementId": 4242, "linkInstanceId": None, "category": "Ducts"},
                                 "representation": "run", "focus": True,
                                 "bounds": {"minX": 9.98, "minY": 19.98, "minZ": 8.98, "maxX": 30.02, "maxY": 21.02, "maxZ": 10.02}}])],
    }
    files["ev/picture/SA_7-pictures.json"]["steps"][3]["last"]["picked"] = {"text": "Duct 4242", "loss": "4242", "subject": None, "members": None}
    acc = "C:/v/tools/acceptance.py"
    cmd = lambda argv, a, b: {"argv": argv, "cwd": "C:/v", "start": t(a), "end": t(b), "exitCode": 0}  # noqa: E731
    commands = [cmd(["python", acc, "setup", "j0", "--web"], 5, 58),
                cmd(["dotnet", "tool", "run", "pe-revit", "--", "session", "start", "--id", "acc-j0", "--plan"], 6, 7),
                cmd(["dotnet", "tool", "run", "pe-revit", "--", "session", "start", "--id", "acc-j0"], 7, 30),
                cmd(["dotnet", "tool", "run", "pe-revit", "--", "doc", "open", "C:/tmp/copy.rvt"], 30, 55),
                cmd(["node", "--import", "jiti/register", "src/main.ts", "script", "execute"], 60, 70),
                cmd(["node", "tools/space-proof/picture.ts", "journey", "j0", "SA 7", "EX 7"], 100, 190),
                cmd(["node", "--import", "jiti/register", "src/main.ts", "host", "call", "--key", "revit.detail.space-rows"], 200, 204),
                cmd(["python", acc, "teardown", "j0"], 210, 230)]
    for rel, body in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(json.dumps(body, indent=1), encoding="utf8")
    (root / "ev/commands.jsonl").write_text("".join(json.dumps(c) + "\n" for c in commands), encoding="utf8")
    (root / "ev/j0-stamps.jsonl").write_text(json.dumps({"phase": "dispatched", "utc": t(1)}) + "\n", encoding="utf8")
    (root / "ev/guard-probe.jsonl").write_text("".join(json.dumps(e) + "\n" for e in ({"event": "armed"}, {"private": 1}, {"event": "gone"})), encoding="utf8")


def mutate(root: Path, rel: str, change) -> None:
    path = root / rel
    if rel.endswith(".jsonl"):
        rows = [json.loads(line) for line in path.read_text(encoding="utf8").splitlines() if line.strip()]
        rows = change(rows)
        path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf8")
        return
    body = json.loads(path.read_text(encoding="utf8"))
    body = change(body) or body
    path.write_text(json.dumps(body, indent=1), encoding="utf8")


PICTURE = "ev/picture/SA_7-pictures.json"


def _refused_probe(b):  # Turbo shape: a report carrying a refusal while the process exited 0.
    b["exitCode"] = 0
    b["response"] = {"kind": "refused", "code": "RefusedQueueUnresponsive", "reason": "Revit queue did not answer"}


def _swapped_scene(b):  # The scene answered for another model's document and another system.
    calls = b["steps"][1]["network"]["requests"]
    calls[0]["document"] = "doc-cleremont"
    b["steps"][0]["network"]["requests"][0]["system"] = "SA 19"


def _old_route(b):  # A recorded call to the retired /ducts snapshot.
    b["steps"][0]["network"]["requests"].append({"requestId": "r9", "operation": "ducts.snapshot", "document": "doc-chadds",
                                                  "url": "http://127.0.0.1:9/call", "body": '{"key":"ducts.snapshot"}'})


NEGATIVES = {
    "refused-probe-exit-0": ("ev/j0-pea.json", _refused_probe, "pea: refused (RefusedQueueUnresponsive)"),
    "swapped-scene": (PICTURE, _swapped_scene, "swapped scene: revit.detail.space-scene call"),
    "old-route": (PICTURE, _old_route, "old route: picture call r9 used ducts.snapshot"),
    "old-route-command": ("ev/commands.jsonl", lambda rows: rows[:1] + [{**rows[1], "argv": ["python", "tools/space-proof/run.py", "run"]}] + rows[2:],
                          "old route: command python tools/space-proof/run.py"),
    "issue-marker-pick": (PICTURE, lambda b: b["steps"][3]["action"].update(kind="issue-marker", issue="iss-7", hit='[{"elementId":4242}]'),
                          "pick hit an issue marker"),
    "missing-counter": (PICTURE, lambda b: b["steps"][1]["network"].pop("sceneRecaptures"), "missing counter: step detailed network.sceneRecaptures"),
    "progress-regression": (PICTURE, lambda b: b["steps"][2]["network"]["requests"][0].update(
        response=json.dumps({"elements": 1500, "focus": 30})), "acquired set shrank: SA 7 elements 2000 -> 1500"),
    "frame-regression": (PICTURE, lambda b: b["steps"][2]["last"].update(frame=5), "progress regressed: step radius frame 40 -> 5"),
    "missing-timing-split": ("ev/commands.jsonl", lambda rows: [r for r in rows if "doc" not in r["argv"]], "missing timing split: modelOpenMs"),
    "total-only": ("ev/j0-stamps.jsonl", lambda rows: [], "missing timing split: dispatchMs"),
    "leftover-guard": ("ev/guard-probe.jsonl", lambda rows: rows[:-1], "leftover helper: guard-probe.jsonl never recorded its exit"),
    "leftover-session": ("ev/teardown.json", lambda b: b.update(sessionsStopped=[], livePids=[1234]), "leftover helper: sessions"),
    "no-teardown-last": ("ev/commands.jsonl", lambda rows: rows[:-1], "teardown was not the last recorded command"),
    "witness-after-product": ("ev/j0-witness.json", lambda b: b.update(endedUtc="2026-12-17T10:59:00+00:00"), "witness was not chosen before product output"),
    "coordinates-disagree": ("ev/j0-pea.json", lambda b: b["response"]["result"]["data"].update(
        box=[0, 0, 0, 1, 1, 1, 11.0, 20.0, 9.0, 31.0, 21.0, 10.0]), "coordinates disagree (pea-native)"),
    "link-swapped-source": ("ev/j0-pea.json", lambda b: b["response"]["result"]["data"].update(source=[1, 2]), "names witness 4242 from source host 0 times"),
    "ifc-unloaded": ("ev/j0-pea.json", lambda b: b["response"]["result"]["data"]["evidence"]["sources"][1].update(availability="unloaded"),
                     "required placement a3643175"),
    "rotation-disagree": ("ev/j0-pea.json", lambda b: b["response"]["result"]["data"]["evidence"]["sources"][2].update(
        toHost=[0.866, 0.5, 0, 0, -0.5, 0.866, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), "placement arch: native rotated=False, Pea transform rotated=True"),
}


def walden(root: Path, disclosed: bool) -> None:
    """The good run re-cast as Walden: one natively unloaded link, disclosed (or not) by Pea's sources."""
    good_run(root)
    mutate(root, "run.json", lambda b: b["modelCopies"][0].update(source="C:/m/Walden_2192_R26.rvt"))
    mutate(root, "ev/j0-witness.json", lambda b: b["witness"]["placements"].append(
        {"linkUniqueId": "mep-link", "name": "Walden MEP", "loaded": False, "rotated": False}))
    if disclosed:
        mutate(root, "ev/j0-pea.json", lambda b: b["response"]["result"]["data"]["evidence"]["sources"].append(
            {"placement": {"hostDocumentKey": "doc-chadds", "linkUniqueId": "mep-link"}, "toHost": None, "availability": "unloaded"}))


def selftest() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        good = Path(tmp) / "good"
        good_run(good)
        verdict = check(good, "chadds")
        assert verdict["verdict"] == "PASS", verdict["problems"]
        assert all(v is not None for v in (verdict["timing"][k] for k in TIMING)), verdict["timing"]
        print(f"good run: PASS (offsets {verdict['offsetsFt']}, timing {verdict['timing']})")
        for name, (rel, change, expected) in NEGATIVES.items():
            bad = Path(tmp) / name
            good_run(bad)
            mutate(bad, rel, change)
            v = check(bad, "chadds")
            hits = [msg for msg in v["problems"] if expected in msg]
            assert v["verdict"] == "REJECT" and hits, f"{name}: expected '{expected}' in {v['problems']}"
            print(f"{name}: REJECT · {hits[0]}")
        v = check(good, "cleremont")
        assert v["verdict"] == "REJECT" and any("run model is not" in m for m in v["problems"]), v["problems"]
        print(f"model-swap: REJECT · {next(m for m in v['problems'] if 'run model is not' in m)}")
        walden(Path(tmp) / "walden-ok", disclosed=True)
        v = check(Path(tmp) / "walden-ok", "walden")
        assert v["verdict"] == "PASS", v["problems"]
        walden(Path(tmp) / "walden-hidden", disclosed=False)
        v = check(Path(tmp) / "walden-hidden", "walden")
        assert v["verdict"] == "REJECT" and any("missing link mep-link" in m for m in v["problems"]), v["problems"]
        print(f"walden: disclosed missing link PASS; hidden missing link REJECT · {v['problems'][0]}")
    print(f"j0 selftest ok ({len(NEGATIVES)} negatives rejected for the named reason, good run accepted)")
    return 0


def main(argv: list[str]) -> int:
    if not argv:
        sys.exit(__doc__)
    verb, rest = argv[0], argv[1:]
    if verb == "selftest":
        return selftest()
    if verb == "plan":
        return plan(rest[0], rest[1] if len(rest) > 1 else None)
    if verb == "stamp":
        return stamp(rest[0], rest[1])
    if verb == "witness":
        return witness(rest[0], rest[1], rest[2] if len(rest) > 2 else None)
    if verb == "pea":
        return pea(rest[0])
    if verb == "check":
        root = Path(rest[0]) if Path(rest[0]).is_dir() else accept(rest[0])
        if not root.is_dir():
            sys.exit(f"No run folder {root}")
        verdict = check(root, rest[1])
        (root / "ev").mkdir(parents=True, exist_ok=True)
        (root / "ev" / "j0-verdict.json").write_text(json.dumps(verdict, indent=1), encoding="utf8")
        print(json.dumps(verdict, indent=1))
        return 0 if verdict["verdict"] == "PASS" else 1
    sys.exit(__doc__)


if __name__ == "__main__":
    sys.path.insert(0, str(HERE))
    raise SystemExit(main(sys.argv[1:]))
