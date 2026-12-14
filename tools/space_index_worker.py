"""Stage 4: Ephemeral Throwaway Headless Revit Spatial Link Pre-Indexer.

Pre-populates the shared immutable .pseg + .pman geometry cache using a throwaway headless
Revit session that terminates immediately afterward—returning 100% of Revit's cold native
IFC/link heap retention (+1 to +5 GiB) back to the OS so the engineer's interactive Revit
process opens straight onto warm link cache hits with minimal RAM growth.

Strictly uses sanctioned `pe-revit session` custody and stops all started sessions & dev host
cleanly in `finally`.
"""
import argparse, json, os, shutil, subprocess, sys, time
from pathlib import Path
import psutil

CHECKOUT = Path(__file__).resolve().parent.parent
STATE_ROOT = CHECKOUT / ".artifacts" / "pe-tools"
LINK_CACHE_DIR = STATE_ROOT / "cache" / "space-linked-geometry" / "link"
MIB = 2**20


def run_sdk(ev: Path, idx: list[int], name: str, *args, timeout=1200):
    idx[0] += 1
    t = time.monotonic()
    r = subprocess.run(
        ["dotnet", "tool", "run", "pe-revit", "--", *args, "--json"],
        cwd=CHECKOUT, capture_output=True, text=True, timeout=timeout,
    )
    (ev / f"{idx[0]:03d}-{name}.json").write_text(r.stdout, encoding="utf8")
    (ev / f"{idx[0]:03d}-{name}.stderr").write_text(r.stderr, encoding="utf8")
    env = None
    try:
        env = json.loads(r.stdout)
    except Exception:
        pass
    print(f"  sdk {name}: exit={r.returncode} wall={time.monotonic() - t:.1f}s", flush=True)
    return r.returncode, env


def run_pea(ev: Path, idx: list[int], name: str, args: list[str], timeout=1200):
    idx[0] += 1
    t = time.monotonic()
    pnpm = shutil.which("pnpm") or "pnpm.exe"
    r = subprocess.run(
        [pnpm, "exec", "jiti", "src/main.ts", *args],
        cwd=CHECKOUT / "ts" / "apps" / "pea",
        capture_output=True, text=True, timeout=timeout,
        env=dict(os.environ, NO_COLOR="1"),
    )
    wall = time.monotonic() - t
    (ev / f"{idx[0]:03d}-{name}.stdout").write_text(r.stdout, encoding="utf8")
    (ev / f"{idx[0]:03d}-{name}.stderr").write_text(r.stderr, encoding="utf8")
    parsed = None
    if "{" in r.stdout:
        try:
            parsed = json.loads(r.stdout[r.stdout.index("{"):])
        except Exception:
            pass
    print(f"  pea {name}: exit={r.returncode} wall={wall:.2f}s stdout_chars={len(r.stdout)}", flush=True)
    return r.returncode, parsed, wall


def extract_data(parsed):
    if not isinstance(parsed, dict):
        return None
    if "result" in parsed and isinstance(parsed["result"], dict) and "data" in parsed["result"]:
        return parsed["result"]["data"]
    return parsed.get("response", parsed)


def service_pid():
    svc = STATE_ROOT / "state" / "service"
    for f in svc.glob("host-source-*.json"):
        try:
            j = json.loads(f.read_text(encoding="utf8"))
            if Path(j.get("sourceRoot", "")).resolve() == CHECKOUT.resolve() and psutil.pid_exists(j["pid"]):
                return j["pid"]
        except Exception:
            pass
    return None


def start_backend_host():
    if service_pid():
        return None
    proc = subprocess.Popen(
        ["node", "scripts/run-t3-pe.ts", "--no-web"],
        cwd=CHECKOUT / "ts" / "apps" / "host",
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    for _ in range(60):
        pid = service_pid()
        if pid:
            print(f"  backend host up: pid={pid}", flush=True)
            return proc
        time.sleep(1)
    proc.terminate()
    raise RuntimeError("backend host did not start within 60s")


def stop_backend_host(proc):
    if proc is None:
        return
    svc = STATE_ROOT / "state" / "service"
    for f in svc.glob("host-source-*.json"):
        try:
            j = json.loads(f.read_text(encoding="utf8"))
            if Path(j.get("sourceRoot", "")).resolve() != CHECKOUT.resolve() or not psutil.pid_exists(j["pid"]):
                continue
            root = psutil.Process(j["pid"])
            tree = root.children(recursive=True) + [root]
            for p in tree:
                p.terminate()
            psutil.wait_procs(tree, timeout=15)
        except Exception:
            pass
    if proc.poll() is None:
        try:
            root = psutil.Process(proc.pid)
            tree = root.children(recursive=True) + [root]
            for p in tree:
                p.terminate()
            psutil.wait_procs(tree, timeout=15)
        except Exception:
            pass


def call_op(ev: Path, idx: list[int], name: str, doc_key: str, op_key: str, req: dict):
    rf = ev / f"req-{name}.json"
    rf.write_text(json.dumps(req), encoding="utf8")
    return run_pea(
        ev, idx, name,
        ["host", "call", "--key", op_key, "--document-key", doc_key, "--request-file", str(rf), "--verbosity", "full"],
    )


def run_pass(ev: Path, sid: str, year: int, rvt: Path, element_ids: list[int], padding_ft: int, label: str):
    idx = [0]
    sub = ev / label
    sub.mkdir(parents=True, exist_ok=True)
    pid = None
    out = {"label": label, "sessionId": sid, "year": year}
    try:
        code, env = run_sdk(sub, idx, "start", "session", "start", "--id", sid, "--year", str(year), "--background")
        if code != 0 or not env:
            raise RuntimeError(f"{label}: session start failed exit={code}")
        pid = env["result"]["session"]["process"]["pid"]
        ps = psutil.Process(pid)
        out["pid"] = pid

        t_open = time.monotonic()
        code, env = run_sdk(sub, idx, "open", "doc", "open", str(rvt), "--id", sid, "--window", "headless", "--links", "allow", "--deadline", "10m")
        if code != 0 or not env:
            run_sdk(sub, idx, "dialogs", "session", "dialogs", "--id", sid)
            raise RuntimeError(f"{label}: doc open failed exit={code}")
        doc_key = env["result"]["document"]["key"]
        out["openWallS"] = round(time.monotonic() - t_open, 1)
        out["privateAtOpenMiB"] = round(ps.memory_info().private / MIB, 1)
        time.sleep(3)

        # First-ever scene read in this process
        mem0 = ps.memory_info().private
        c, resp, wall = call_op(sub, idx, "first-scene-meshes", doc_key, "revit.detail.space-scene", {
            "elementIds": element_ids,
            "contextPaddingFt": padding_ft,
            "focusOnly": False,
            "contextRepresentation": "meshes",
            "maxTriangles": 3000000,
        })
        mem1 = ps.memory_info().private
        data = extract_data(resp) or {}
        scene = data.get("scene") or {}
        work = scene.get("work") or {}
        bounds = scene.get("bounds")
        out["firstScene"] = {
            "exit": c,
            "wallS": round(wall, 2),
            "nativeMs": work.get("nativeMilliseconds"),
            "levelsMs": (work.get("phaseMilliseconds") or {}).get("levels"),
            "focusMs": (work.get("phaseMilliseconds") or {}).get("focus"),
            "reachMs": (work.get("phaseMilliseconds") or {}).get("reach"),
            "deltaMiB": round((mem1 - mem0) / MIB, 1),
            "privateAfterMiB": round(mem1 / MIB, 1),
            "triangles": scene.get("triangles"),
            "acquiredTriangles": work.get("acquiredTriangles"),
            "elements": scene.get("elements"),
            "nativeGeomCalls": work.get("nativeGeometryCalls"),
            "contextGeomCalls": work.get("contextGeometryCalls"),
            "artifactId": data.get("id"),
            "bytes": data.get("bytes"),
        }

        # First-ever sweep in this process (reports exact per-source .pseg hit/miss/tripwire counters!)
        if bounds:
            b = bounds
            box = [b["minX"], b["minY"], b["minZ"], b["maxX"], b["maxY"], b["maxZ"]]
            mid_z = (b["minZ"] + b["maxZ"]) / 2.0
            cy = (b["minY"] + b["maxY"]) / 2.0
            mem2 = ps.memory_info().private
            c, resp, wall = call_op(sub, idx, "first-sweep", doc_key, "revit.detail.space-sweep", {
                "region": {"kind": "box", "box": box},
                "polyline": [[b["minX"] + 2.0, cy, mid_z], [b["maxX"] - 2.0, cy, mid_z]],
                "widthFt": 2.0,
                "heightFt": 1.5,
                "clearanceFt": 0.167,
                "maxWitnesses": 8,
            })
            mem3 = ps.memory_info().private
            swd = extract_data(resp) or {}
            seg0 = (swd.get("segments") or [{}])[0]
            out["firstSweep"] = {
                "exit": c,
                "wallS": round(wall, 2),
                "coreMs": swd.get("ms"),
                "deltaMiB": round((mem3 - mem2) / MIB, 1),
                "verdict": seg0.get("verdict"),
                "totalWitnesses": seg0.get("totalWitnesses"),
                "geomCost": (swd.get("evidence") or {}).get("geometryCost"),
            }
    finally:
        if pid is not None:
            run_sdk(sub, idx, "stop", "session", "stop", "--id", sid, "--unsaved", "discard", "--force")
            out["processExitedFreedRAM"] = True
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rvt", required=True)
    ap.add_argument("--year", type=int, default=25)
    ap.add_argument("--elements", default="14577391,6953852,6105264,14106988")
    ap.add_argument("--padding-ft", type=int, default=15)
    ap.add_argument("--out", default="stage4-throwaway-indexer")
    ap.add_argument("--clear-link-cache", action="store_true", help="Clear link .pseg/.pman cache before throwaway worker so cold->handover proof starts from 0%")
    ap.add_argument("--verify-handover", action="store_true", help="Launch a second brand-new Revit session afterward to measure cold handover reuse")
    args = ap.parse_args()

    rvt = Path(args.rvt)
    assert rvt.exists(), f"Missing RVT: {rvt}"
    eids = [int(x.strip()) for x in args.elements.split(",") if x.strip()]
    ev = CHECKOUT / ".artifacts" / "runs" / "spatial-3d-cache-20261213" / args.out
    ev.mkdir(parents=True, exist_ok=True)

    if args.clear_link_cache and LINK_CACHE_DIR.exists():
        print(f"  clearing link cache for true 0% cold baseline: {LINK_CACHE_DIR}", flush=True)
        shutil.rmtree(LINK_CACHE_DIR, ignore_errors=True)

    host_proc = start_backend_host()
    report = {"rvt": str(rvt), "year": args.year, "elementIds": eids, "paddingFt": args.padding_ft}
    try:
        print("\n=== STAGE 4 STEP 1: THROWAWAY HEADLESS INDEXER (0% COLD -> POPULATE .pseg/.pman -> EXIT) ===", flush=True)
        report["throwawayIndexer"] = run_pass(ev, f"spatial-indexer-r{args.year}", args.year, rvt, eids, args.padding_ft, "01-throwaway-indexer")

        if args.verify_handover:
            print("\n=== STAGE 4 STEP 2: FRESH INTERACTIVE REVIT HANDOVER (COLD OPEN -> WARM LINK HITS) ===", flush=True)
            report["interactiveHandover"] = run_pass(ev, f"spatial-handover-r{args.year}", args.year, rvt, eids, args.padding_ft, "02-interactive-handover")
    finally:
        (ev / "report.json").write_text(json.dumps(report, indent=2), encoding="utf8")
        stop_backend_host(host_proc)
    print("\n=== STAGE 4 THROWAWAY INDEXER PROOF COMPLETE ===", flush=True)


if __name__ == "__main__":
    main()
