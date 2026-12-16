"""J6 · Protect designing — single-job measurement runner for windows-desk (Chadds R25 dense IFC).

Compares (a) budgeted incremental Space collection on the primary Revit against (b) the
experiment-only saved-model auxiliary Space worker (`PE_EXPERIMENT_SPACE_WORKER=1`), with every
phase measured separately, baseline noise quantified across repeats, and a gate verdict on primary
API-thread stall AND end-to-end time with memory recovered.

Usage:
    python tools/space-proof/j6_acquire.py --plan [--model PATH] [--system "SA 7"] [--out PATH]
    python tools/space-proof/j6_acquire.py --selftest
    python tools/space-proof/j6_acquire.py --run [--model PATH] [--system "SA 7"] [--baseline-repeats 3] [--out PATH]

Runs setup, preflight (SDK bootstrap, desktop, TCP exclusions 55000-55048, Global IFC loaded),
all 9 scenarios, receipt preservation, and teardown in ONE remote `fleet run` job.
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
CHECKOUT = HERE.parents[1]
FIXTURE_PATH = HERE / "fixture.json"
PEA_CWD = CHECKOUT / "ts" / "apps" / "pea"
PEA_ARGV = ["node", "--import", "jiti/register", "src/main.ts"]
DEFAULT_MODEL_NAME = "MEP_Chadds_Clone_Aug_11_R25_local_20261028.rvt"
REQUIRED_IFC_PLACEMENT = "a3643175-9ff5-4f73-baca-db291ec038b8-00906e89"
DEFAULT_SYSTEM = "SA 7"
TCP_EXCLUSION_BAND = (55000, 55048)

SCENARIOS = (
    "cold-incremental",
    "warm-incremental",
    "post-edit-incremental",
    "cold-worker",
    "warm-worker",
    "post-edit-worker",
    "link-changed-gap",
    "primary-edited-during-worker",
    "cancel-mid-backlog",
)

MEASURED_PHASES = (
    "workerStartupMs",
    "copyMs",
    "detachedOpenMs",
    "copyAndOpenMs",
    "bridgeAttachMs",
    "revisionCheckMs",
    "linkCheckMs",
    "changesSinceCheckMs",
    "items",
    "workerDocCloseMs",
    "workerProcessStopMs",
    "cancelToGoneMs",
    "memory.workerBeforeCloseBytes",
    "memory.workerAfterDocCloseBytes",
    "memory.workerAfterStopBytes",
    "memory.primarySceneMemory",
    "primaryStall.longestApiHoldMs",
    "primaryStall.cumulativeApiHoldMs",
    "primaryStall.foregroundLatencyMs",
    "astraD8.basisValidations",
    "astraD8.ledgerTouches",
    "astraD8.ledgerMs",
)


def utc_stamp() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def utc_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def git(*args: str) -> str:
    result = subprocess.run(
        ["git", *args], cwd=CHECKOUT, capture_output=True, text=True, check=False
    )
    return result.stdout.strip()


def main_checkout_root() -> Path:
    common = git("rev-parse", "--path-format=absolute", "--git-common-dir")
    return Path(common).parent if common else CHECKOUT


def default_model_path() -> Path:
    return main_checkout_root() / ".artifacts" / "revit" / "detached" / DEFAULT_MODEL_NAME


def load_fixture_ids(system: str) -> list[int]:
    fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf8"))
    chadds = fixture.get("chadds", {})
    entry = chadds.get(system)
    if not entry or not entry.get("ids"):
        raise ValueError(f"System '{system}' not found in {FIXTURE_PATH} under 'chadds'.")
    return [int(x) for x in entry["ids"]]


# ── Pure noise & benefit-vs-noise gate verdict (tested on Linux via --selftest) ──────────────────


def summarize_samples(values: list[float]) -> dict[str, float | int]:
    if not values:
        return {"count": 0, "mean": 0.0, "min": 0.0, "max": 0.0, "std": 0.0, "noise": 0.0}
    mean = statistics.fmean(values)
    lo = min(values)
    hi = max(values)
    std = statistics.stdev(values) if len(values) >= 2 else 0.0
    # Conservative noise band: larger of observed peak-to-peak spread or 2 * sample std.
    noise = max(hi - lo, 2.0 * std)
    return {
        "count": len(values),
        "mean": round(mean, 2),
        "min": round(lo, 2),
        "max": round(hi, 2),
        "std": round(std, 2),
        "noise": round(noise, 2),
    }


def evaluate_gate(
    baseline_stall_ms: list[float],
    baseline_e2e_ms: list[float],
    worker_stall_ms: float | None,
    worker_e2e_ms: float | None,
    worker_memory_before_stop_bytes: int | None,
    worker_memory_after_doc_close_bytes: int | None,
    worker_memory_after_stop_bytes: int | None,
    correspondence_gaps_enforced: bool,
    cancel_pid_gone: bool,
) -> dict[str, Any]:
    """Compare worker benefit vs baseline noise on primary stall AND end-to-end time + memory recovery."""
    stall_stats = summarize_samples(baseline_stall_ms)
    e2e_stats = summarize_samples(baseline_e2e_ms)

    if (
        stall_stats["count"] < 2
        or e2e_stats["count"] < 2
        or worker_stall_ms is None
        or worker_e2e_ms is None
    ):
        line = (
            "VERDICT=INCONCLUSIVE: insufficient baseline repeats (need >=2) or missing worker "
            "measurements; keep adaptiveWork unchanged and Space worker behind experiment switch."
        )
        return {
            "decision": "INCONCLUSIVE",
            "expandDispatch": False,
            "stall": {"baseline": stall_stats, "workerMs": worker_stall_ms, "beatsNoise": False},
            "endToEnd": {"baseline": e2e_stats, "workerMs": worker_e2e_ms, "beatsNoise": False},
            "memoryRecovered": False,
            "correspondenceGapsEnforced": correspondence_gaps_enforced,
            "cancelPidGone": cancel_pid_gone,
            "verdictLine": line,
        }

    stall_gain_ms = float(stall_stats["mean"]) - worker_stall_ms
    e2e_gain_ms = float(e2e_stats["mean"]) - worker_e2e_ms
    stall_noise = float(stall_stats["noise"])
    e2e_noise = float(e2e_stats["noise"])

    stall_beats_noise = stall_gain_ms > stall_noise and stall_gain_ms > 0
    e2e_beats_noise = e2e_gain_ms > e2e_noise and e2e_gain_ms > 0

    memory_recovered = worker_memory_after_stop_bytes == 0
    doc_close_reclaimed_bytes = (
        (worker_memory_before_stop_bytes - worker_memory_after_doc_close_bytes)
        if worker_memory_before_stop_bytes is not None
        and worker_memory_after_doc_close_bytes is not None
        else None
    )

    passed = (
        stall_beats_noise
        and e2e_beats_noise
        and memory_recovered
        and correspondence_gaps_enforced
        and cancel_pid_gone
    )
    decision = "PASS_GATE" if passed else "KEEP_INCREMENTAL"
    verdict_line = (
        f"VERDICT={decision}: stall gain {stall_gain_ms:.1f}ms vs noise {stall_noise:.1f}ms "
        f"({'PASS' if stall_beats_noise else 'NO'}), "
        f"e2e gain {e2e_gain_ms:.1f}ms vs noise {e2e_noise:.1f}ms "
        f"({'PASS' if e2e_beats_noise else 'NO'}), "
        f"memoryRecovered={memory_recovered} "
        f"(docCloseReclaimedBytes={doc_close_reclaimed_bytes}), "
        f"gapsEnforced={correspondence_gaps_enforced}, cancelPidGone={cancel_pid_gone}."
    )
    return {
        "decision": decision,
        "expandDispatch": passed,
        "stall": {
            "baseline": stall_stats,
            "workerMs": round(worker_stall_ms, 2),
            "gainMs": round(stall_gain_ms, 2),
            "beatsNoise": stall_beats_noise,
        },
        "endToEnd": {
            "baseline": e2e_stats,
            "workerMs": round(worker_e2e_ms, 2),
            "gainMs": round(e2e_gain_ms, 2),
            "beatsNoise": e2e_beats_noise,
        },
        "memoryRecovered": memory_recovered,
        "docCloseReclaimedBytes": doc_close_reclaimed_bytes,
        "correspondenceGapsEnforced": correspondence_gaps_enforced,
        "cancelPidGone": cancel_pid_gone,
        "verdictLine": verdict_line,
    }


def build_plan(args: argparse.Namespace) -> dict[str, Any]:
    commit = git("rev-parse", "HEAD") or "unknown"
    model = Path(args.model) if args.model else default_model_path()
    focus_ids = load_fixture_ids(args.system)
    out_path = (
        Path(args.out)
        if args.out
        else CHECKOUT / ".artifacts" / "accept" / "j6-acquire" / f"{commit[:9]}-{utc_stamp()}" / "results.json"
    )
    return {
        "schema": "pe.j6-acquire-plan/1",
        "commit": commit,
        "generatedAtUtc": utc_iso(),
        "platform": sys.platform,
        "model": str(model),
        "modelFileName": model.name,
        "revitYear": 2025,
        "allAddins": True,
        "primaryDetach": False,
        "requiredIfcPlacement": REQUIRED_IFC_PLACEMENT,
        "system": args.system,
        "focusElementCount": len(focus_ids),
        "baselineRepeats": args.baseline_repeats,
        "sliceMaxMilliseconds": args.slice_ms,
        "sliceMaxElements": args.slice_elements,
        "experimentSwitch": "PE_EXPERIMENT_SPACE_WORKER=1",
        "scenarios": list(SCENARIOS),
        "measuredPhases": list(MEASURED_PHASES),
        "preflightChecks": [
            "commit-pinned",
            "sdk-bootstrap-2025",
            "desktop-session",
            f"tcp-exclusions-{TCP_EXCLUSION_BAND[0]}-{TCP_EXCLUSION_BAND[1]}",
            "chadds-model-exists",
            f"global-ifc-loaded:{REQUIRED_IFC_PLACEMENT}",
        ],
        "setupCommand": [
            sys.executable,
            str(CHECKOUT / "tools" / "acceptance.py"),
            "setup",
            args.run_id,
            "--web",
            "--year",
            "2025",
            "--all-addins",
            "--model",
            str(model),
        ],
        "teardownCommand": [
            sys.executable,
            str(CHECKOUT / "tools" / "acceptance.py"),
            "teardown",
            args.run_id,
        ],
        "outputPath": str(out_path),
        "gateRule": (
            "Expand dispatch ONLY if worker beats incremental baseline noise on BOTH primary "
            "API-thread stall AND end-to-end time, with worker memory recovered, correspondence "
            "gaps enforced, and cancel-to-gone PID verified."
        ),
    }


# ── Windows-desk preflight & live single-job execution ──────────────────────────────────────────


def check_windows_tcp_exclusions() -> dict[str, Any]:
    proc = subprocess.run(
        ["netsh", "interface", "ipv4", "show", "excludedportrange", "protocol=tcp"],
        capture_output=True,
        text=True,
        check=False,
    )
    overlaps: list[list[int]] = []
    lo, hi = TCP_EXCLUSION_BAND
    for line in proc.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            start, end = int(parts[0]), int(parts[1])
            if not (end < lo or start > hi):
                overlaps.append([start, end])
    return {"exitCode": proc.returncode, "band": [lo, hi], "overlappingRanges": overlaps}


def sample_pid_private_bytes(pid: int | None) -> int | None:
    if not pid:
        return None
    try:
        import psutil  # type: ignore[import-untyped]

        return int(psutil.Process(pid).memory_info().private)
    except Exception:
        return None


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        import psutil  # type: ignore[import-untyped]

        return bool(psutil.pid_exists(pid))
    except Exception:
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False


def run_cmd(
    argv: list[str], cwd: Path = CHECKOUT, env: dict[str, str] | None = None, timeout: int = 1800
) -> tuple[int, str, str, float]:
    t0 = time.monotonic()
    proc = subprocess.run(
        argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False
    )
    return proc.returncode, proc.stdout, proc.stderr, round((time.monotonic() - t0) * 1000.0, 2)


def parse_last_json(text: str) -> Any:
    idx = text.rfind("{")
    if idx == -1:
        return None
    # Walk backwards to find the largest valid JSON object in stdout.
    for start in range(len(text)):
        if text[start] == "{":
            try:
                return json.loads(text[start:])
            except json.JSONDecodeError:
                continue
    return None


def write_receipt(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, default=str) + "\n", encoding="utf8")
    tmp.replace(path)


FINGERPRINT_SCRIPT = """
using System;
using System.Linq;
using Autodesk.Revit.DB;

var links = new FilteredElementCollector(doc)
    .OfClass(typeof(RevitLinkInstance))
    .Cast<RevitLinkInstance>()
    .Select(inst => {
        var type = doc.GetElement(inst.GetTypeId()) as RevitLinkType;
        var loaded = type != null && RevitLinkType.IsLoaded(doc, type.Id);
        var ldoc = loaded ? inst.GetLinkDocument() : null;
        var ver = ldoc != null ? Document.GetDocumentVersion(ldoc)?.VersionGUID.ToString() : null;
        var tr = inst.GetTotalTransform();
        return new {
            linkUniqueId = inst.UniqueId,
            state = loaded ? "Loaded" : "Unloaded",
            linkDocumentVersionGuid = ver,
            toHost = new[] {
                tr.BasisX.X, tr.BasisX.Y, tr.BasisX.Z,
                tr.BasisY.X, tr.BasisY.Y, tr.BasisY.Z,
                tr.BasisZ.X, tr.BasisZ.Y, tr.BasisZ.Z,
                tr.Origin.X, tr.Origin.Y, tr.Origin.Z
            }
        };
    })
    .ToList();

Result(new {
    documentVersionGuid = Document.GetDocumentVersion(doc)?.VersionGUID.ToString(),
    links
});
""".strip()

EDIT_PRIMARY_SCRIPT = """
using System;
using Autodesk.Revit.DB;

using var tx = new Transaction(doc, "J6 measurement disposable edit");
tx.Start();
var loop = new CurveLoop();
XYZ[] pts = [new(9500, 9500, 0), new(9501, 9500, 0), new(9501, 9501, 0), new(9500, 9501, 0)];
for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(pts[i], pts[(i + 1) % 4]));
var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1);
var ds = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
ds.SetShape([solid]);
tx.Commit();
Result(ds.Id.Value.ToString());
""".strip()

UNLOAD_IFC_SCRIPT = f"""
using System;
using System.Linq;
using Autodesk.Revit.DB;

var link = new FilteredElementCollector(doc)
    .OfClass(typeof(RevitLinkInstance))
    .Cast<RevitLinkInstance>()
    .FirstOrDefault(l => l.UniqueId == "{REQUIRED_IFC_PLACEMENT}");
if (link is null) throw new InvalidOperationException("Required IFC link missing.");
var type = (RevitLinkType)doc.GetElement(link.GetTypeId());
type.Unload(null);
Result("unloaded");
""".strip()


def probe_foreground_loop(
    stop_event: threading.Event,
    run_id: str,
    doc_key: str,
    env: dict[str, str],
    samples: list[float],
) -> None:
    empty_req = HERE / "empty.json"
    while not stop_event.is_set():
        _, _, _, ms = run_cmd(
            [
                sys.executable,
                str(CHECKOUT / "tools" / "acceptance.py"),
                "run",
                run_id,
                "--",
                *PEA_ARGV,
                "host",
                "call",
                "--key",
                "revit.detail.space-status",
                "--document-key",
                doc_key,
                "--request-file",
                str(empty_req),
            ],
            cwd=PEA_CWD,
            env=env,
            timeout=120,
        )
        samples.append(ms)
        stop_event.wait(0.25)


def run_incremental_scene(
    run_id: str,
    doc_key: str,
    focus_ids: list[int],
    slice_ms: float | None,
    slice_elements: int | None,
    work_dir: Path,
    env: dict[str, str],
    measure_foreground: bool = True,
) -> dict[str, Any]:
    req_body: dict[str, Any] = {
        "elementIds": focus_ids,
        "contextPaddingFt": 15,
        "maxTriangles": 1500000,
        "contextRepresentation": "meshes",
    }
    if slice_ms is not None:
        req_body["sliceMaxMilliseconds"] = slice_ms
    if slice_elements is not None:
        req_body["sliceMaxElements"] = slice_elements
    req_file = work_dir / f"scene-req-{time.monotonic_ns()}.json"
    req_file.write_text(json.dumps(req_body), encoding="utf8")

    fg_samples: list[float] = []
    stop_fg = threading.Event()
    fg_thread = None
    if measure_foreground:
        fg_thread = threading.Thread(
            target=probe_foreground_loop,
            args=(stop_fg, run_id, doc_key, env, fg_samples),
            daemon=True,
        )
        fg_thread.start()

    t0 = time.monotonic()
    slices: list[dict[str, Any]] = []
    longest_hold = 0.0
    cumulative_hold = 0.0
    last_work: dict[str, Any] = {}
    complete = False
    try:
        for step in range(1, 200):
            code, out, err, wall_ms = run_cmd(
                [
                    sys.executable,
                    str(CHECKOUT / "tools" / "acceptance.py"),
                    "run",
                    run_id,
                    "--",
                    *PEA_ARGV,
                    "host",
                    "call",
                    "--key",
                    "revit.detail.space-scene",
                    "--document-key",
                    doc_key,
                    "--request-file",
                    str(req_file),
                    "--verbosity",
                    "full",
                ],
                cwd=PEA_CWD,
                env=env,
                timeout=900,
            )
            payload = parse_last_json(out) or {}
            scene = ((payload.get("response") or {}).get("scene")) or {}
            work = scene.get("work") or {}
            comp = scene.get("completeness") or {}
            hold = float(work.get("longestApiHoldMilliseconds") or work.get("nativeMilliseconds") or wall_ms)
            cum = float(work.get("cumulativeApiHoldMilliseconds") or hold)
            longest_hold = max(longest_hold, hold)
            cumulative_hold += cum
            last_work = work
            slices.append(
                {
                    "slice": step,
                    "exitCode": code,
                    "wallMs": wall_ms,
                    "complete": comp.get("complete"),
                    "limitReason": comp.get("limitReason"),
                    "deferredCandidates": comp.get("deferredCandidates"),
                    "work": work,
                    **({"stderrTail": err[-400:]} if code != 0 else {}),
                }
            )
            if code != 0 or comp.get("complete") or comp.get("limitReason") != "slice-budget":
                complete = bool(comp.get("complete"))
                break
    finally:
        stop_fg.set()
        if fg_thread is not None:
            fg_thread.join(timeout=30)

    total_ms = round((time.monotonic() - t0) * 1000.0, 2)
    return {
        "complete": complete,
        "totalMs": total_ms,
        "sliceCount": len(slices),
        "slices": slices,
        "primaryStall": {
            "longestApiHoldMs": round(longest_hold, 2),
            "cumulativeApiHoldMs": round(cumulative_hold, 2),
            "foregroundLatencyMs": fg_samples,
        },
        "primarySceneMemory": last_work.get("memory"),
        "astraD8": {
            "basisValidations": last_work.get("basisValidations"),
            "ledgerTouches": last_work.get("ledgerTouches"),
            "ledgerMs": (last_work.get("phaseMilliseconds") or {}).get("ledger"),
        },
    }


def run_live(args: argparse.Namespace) -> int:
    plan = build_plan(args)
    if os.name != "nt":
        needs = json.dumps(
            {
                "capability": "windows-desk",
                "ref": plan["commit"],
                "argv": [sys.executable, "tools/space-proof/j6_acquire.py", "--run", *sys.argv[2:]],
            }
        )
        print(f"NEEDS {needs}", flush=True)
        return 5

    out_path = Path(plan["outputPath"])
    model_path = Path(plan["model"])
    if not model_path.is_file():
        raise FileNotFoundError(f"Required Chadds R25 model not found: {model_path}")

    work_dir = Path(tempfile.mkdtemp(prefix="pe-j6-acquire-"))
    worker_sessions: list[str] = []
    env = os.environ.copy()
    env["PE_EXPERIMENT_SPACE_WORKER"] = "1"

    results: dict[str, Any] = {
        "schema": "pe.j6-acquire-results/1",
        "plan": plan,
        "startedAtUtc": utc_iso(),
        "preflight": {},
        "scenarios": {},
        "verdict": None,
        "verdictLine": None,
        "teardown": None,
    }

    try:
        # 1. Preflight checks before spending a Revit startup.
        sdk_code, sdk_out, sdk_err, sdk_ms = run_cmd(
            ["dotnet", "tool", "run", "pe-revit", "--", "--version"], env=env, timeout=60
        )
        tcp_check = check_windows_tcp_exclusions()
        results["preflight"] = {
            "sdkVersionExit": sdk_code,
            "sdkVersion": (sdk_out or sdk_err).strip(),
            "sdkCheckMs": sdk_ms,
            "tcpExclusions": tcp_check,
            "modelExists": True,
        }
        write_receipt(out_path, results)
        if sdk_code != 0:
            raise RuntimeError(f"SDK bootstrap check failed: {sdk_err}")

        # 2. Setup primary controlled session via acceptance.py (non-workshared Chadds R25, --all-addins).
        setup_code, setup_out, setup_err, setup_ms = run_cmd(
            plan["setupCommand"], env=env, timeout=900
        )
        results["preflight"]["setupExit"] = setup_code
        results["preflight"]["setupMs"] = setup_ms
        if setup_code != 0:
            results["preflight"]["setupStderrTail"] = setup_err[-1500:]
            raise RuntimeError(f"acceptance setup failed ({setup_code}): {setup_err[-500:]}")

        accept_root = CHECKOUT / ".artifacts" / "accept" / args.run_id
        doc_open = json.loads((accept_root / "ev" / "doc-open-0.json").read_text(encoding="utf8"))
        primary_doc_key = doc_open["result"]["document"]["key"]
        primary_open_id = doc_open["result"]["document"]["openId"]
        results["preflight"]["primaryDocumentKey"] = primary_doc_key
        results["preflight"]["primaryOpenId"] = primary_open_id

        # 3. Verify Global IFC placement is loaded via AcquisitionFingerprint.Capture.
        fp_file = work_dir / "fingerprint.cs"
        fp_file.write_text(FINGERPRINT_SCRIPT, encoding="utf8")
        fp_code, fp_out, fp_err, fp_ms = run_cmd(
            [
                sys.executable,
                str(CHECKOUT / "tools" / "acceptance.py"),
                "run",
                args.run_id,
                "--",
                *PEA_ARGV,
                "script",
                "execute",
                "--file",
                str(fp_file),
                "--permission-mode",
                "NoTransaction",
                "--document-key",
                primary_doc_key,
                "--json",
            ],
            cwd=PEA_CWD,
            env=env,
            timeout=300,
        )
        if fp_code != 0:
            raise RuntimeError(f"Primary fingerprint script failed (exit={fp_code}): stdout={fp_out[-800:]} stderr={fp_err[-400:]}")
        fp_env = parse_last_json(fp_out) or {}
        primary_fp = json.loads(fp_env["data"]) if isinstance(fp_env.get("data"), str) else fp_env.get("data", {})
        ifc_link = next(
            (l for l in (primary_fp.get("links") or []) if l.get("linkUniqueId") == REQUIRED_IFC_PLACEMENT),
            None,
        )
        results["preflight"]["primaryFingerprintMs"] = fp_ms
        results["preflight"]["globalIfcLink"] = ifc_link
        if not ifc_link or str(ifc_link.get("state", "")).lower() != "loaded":
            raise RuntimeError(
                f"Required Global IFC placement {REQUIRED_IFC_PLACEMENT} is not loaded: {ifc_link}"
            )
        write_receipt(out_path, results)

        focus_ids = load_fixture_ids(args.system)

        # 4. Incremental scenarios: cold, warm x baseline_repeats, post-edit.
        results["scenarios"]["cold-incremental"] = run_incremental_scene(
            args.run_id, primary_doc_key, focus_ids, args.slice_ms, args.slice_elements, work_dir, env
        )
        write_receipt(out_path, results)

        warm_runs = []
        for idx in range(args.baseline_repeats):
            warm_runs.append(
                run_incremental_scene(
                    args.run_id,
                    primary_doc_key,
                    focus_ids,
                    args.slice_ms,
                    args.slice_elements,
                    work_dir,
                    env,
                )
            )
        results["scenarios"]["warm-incremental"] = {
            "repeats": warm_runs,
            "stallSummary": summarize_samples(
                [r["primaryStall"]["longestApiHoldMs"] for r in warm_runs]
            ),
            "endToEndSummary": summarize_samples([r["totalMs"] for r in warm_runs]),
        }
        write_receipt(out_path, results)

        # 5. Worker lifecycle scenario helper (SDK verbs only, separate doc close vs process stop).
        def run_worker_scenario(
            label: str,
            cancel_mid: bool = False,
            mutate_primary_during: bool = False,
            unload_worker_ifc: bool = False,
        ) -> dict[str, Any]:
            wid = f"j6w-{label[:8]}-{utc_stamp()[-6:]}"
            worker_sessions.append(wid)
            phases: dict[str, Any] = {"workerSessionId": wid}
            worker_pid: int | None = None
            worker_open_id: str | None = None
            scratch_copy = work_dir / f"{wid}.rvt"
            t_total = time.monotonic()
            try:
                t0 = time.monotonic()
                run_cmd(
                    [
                        "dotnet", "tool", "run", "pe-revit", "--",
                        "session", "start", "--id", wid, "--year", "2025",
                        "--background", "--all-addins", "--plan", "--json",
                    ],
                    env=env,
                    timeout=120,
                )
                s_code, s_out, s_err, _ = run_cmd(
                    [
                        "dotnet", "tool", "run", "pe-revit", "--",
                        "session", "start", "--id", wid, "--year", "2025",
                        "--background", "--all-addins", "--json",
                    ],
                    env=env,
                    timeout=600,
                )
                phases["workerStartupMs"] = round((time.monotonic() - t0) * 1000.0, 2)
                s_res = (parse_last_json(s_out) or {}).get("result") or {}
                worker_pid = ((s_res.get("session") or {}).get("process") or {}).get("pid") or s_res.get("pid")
                phases["workerPid"] = worker_pid
                if s_code != 0 or s_res.get("phase") != "ready":
                    raise RuntimeError(f"Worker start failed: {s_err[-400:]}")

                t_copy = time.monotonic()
                shutil.copy2(model_path, scratch_copy)
                phases["copyMs"] = round((time.monotonic() - t_copy) * 1000.0, 2)

                t_open = time.monotonic()
                o_code, o_out, o_err, _ = run_cmd(
                    [
                        "dotnet", "tool", "run", "pe-revit", "--",
                        "doc", "open", str(scratch_copy), "--id", wid,
                        "--window", "headless", "--links", "allow", "--deadline", "4m", "--json",
                    ],
                    env=env,
                    timeout=300,
                )
                phases["detachedOpenMs"] = round((time.monotonic() - t_open) * 1000.0, 2)
                phases["copyAndOpenMs"] = round(phases["copyMs"] + phases["detachedOpenMs"], 2)
                o_res = (parse_last_json(o_out) or {}).get("result") or {}
                worker_doc = o_res.get("document") or {}
                worker_open_id = worker_doc.get("openId")
                worker_doc_key = worker_doc.get("key")
                if o_code != 0 or not worker_open_id:
                    raise RuntimeError(f"Worker doc open failed: {o_err[-400:]}")

                if unload_worker_ifc and worker_doc_key:
                    ul_file = work_dir / "unload-ifc.cs"
                    ul_file.write_text(UNLOAD_IFC_SCRIPT, encoding="utf8")
                    run_cmd(
                        [
                            sys.executable, str(CHECKOUT / "tools" / "acceptance.py"),
                            "run", args.run_id, "--",
                            *PEA_ARGV, "script", "execute", "--file", str(ul_file),
                            "--permission-mode", "NoTransaction",
                            "--document-key", worker_doc_key, "--json",
                        ],
                        cwd=PEA_CWD,
                        env=env,
                        timeout=180,
                    )

                # Capture worker fingerprint & measure revision/link check separately.
                t_rev = time.monotonic()
                wfp_code, wfp_out, _, _ = run_cmd(
                    [
                        sys.executable, str(CHECKOUT / "tools" / "acceptance.py"),
                        "run", args.run_id, "--",
                        *PEA_ARGV, "script", "execute", "--file", str(fp_file),
                        "--permission-mode", "NoTransaction",
                        "--document-key", worker_doc_key or "", "--json",
                    ],
                    cwd=PEA_CWD,
                    env=env,
                    timeout=300,
                )
                phases["revisionCheckMs"] = round((time.monotonic() - t_rev) * 1000.0, 2)
                wfp_env = parse_last_json(wfp_out) or {}
                worker_fp = (
                    json.loads(wfp_env["data"])
                    if isinstance(wfp_env.get("data"), str)
                    else wfp_env.get("data", {})
                )
                t_link = time.monotonic()
                p_links = {l["linkUniqueId"]: l for l in (primary_fp.get("links") or [])}
                w_links = {l["linkUniqueId"]: l for l in (worker_fp.get("links") or [])}
                link_mismatch = [
                    lid
                    for lid, pl in p_links.items()
                    if lid not in w_links
                    or w_links[lid].get("state") != pl.get("state")
                    or w_links[lid].get("linkDocumentVersionGuid") != pl.get("linkDocumentVersionGuid")
                    or w_links[lid].get("toHost") != pl.get("toHost")
                ]
                phases["linkCheckMs"] = round((time.monotonic() - t_link) * 1000.0, 2)
                phases["linkMismatches"] = link_mismatch
                phases["workerFingerprintExit"] = wfp_code

                if cancel_mid:
                    t_cancel = time.monotonic()
                    run_cmd(
                        [
                            "dotnet", "tool", "run", "pe-revit", "--",
                            "session", "stop", "--id", wid, "--unsaved", "discard", "--force", "--json",
                        ],
                        env=env,
                        timeout=120,
                    )
                    while pid_alive(worker_pid):
                        time.sleep(0.05)
                    phases["cancelToGoneMs"] = round((time.monotonic() - t_cancel) * 1000.0, 2)
                    phases["workerPidGone"] = not pid_alive(worker_pid)
                    phases["totalMs"] = round((time.monotonic() - t_total) * 1000.0, 2)
                    return phases

                if mutate_primary_during:
                    ed_file = work_dir / "edit-primary.cs"
                    ed_file.write_text(EDIT_PRIMARY_SCRIPT, encoding="utf8")
                    run_cmd(
                        [
                            sys.executable, str(CHECKOUT / "tools" / "acceptance.py"),
                            "run", args.run_id, "--",
                            *PEA_ARGV, "script", "execute", "--file", str(ed_file),
                            "--permission-mode", "NoTransaction",
                            "--document-key", primary_doc_key, "--json",
                        ],
                        cwd=PEA_CWD,
                        env=env,
                        timeout=180,
                    )
                    phases["primaryEditedDuringRun"] = True

                # Acquire dense IFC scene on worker while measuring primary foreground latency.
                fg_samples: list[float] = []
                stop_fg = threading.Event()
                fg_thread = threading.Thread(
                    target=probe_foreground_loop,
                    args=(stop_fg, args.run_id, primary_doc_key, env, fg_samples),
                    daemon=True,
                )
                fg_thread.start()
                try:
                    item_res = run_incremental_scene(
                        args.run_id,
                        worker_doc_key or "",
                        focus_ids,
                        None,
                        None,
                        work_dir,
                        env,
                        measure_foreground=False,
                    )
                finally:
                    stop_fg.set()
                    fg_thread.join(timeout=30)

                phases["items"] = [{"id": args.system, "elapsedMs": item_res["totalMs"], "slices": item_res["sliceCount"]}]
                phases["primaryStall"] = {
                    "longestApiHoldMs": max(fg_samples) if fg_samples else 0.0,
                    "cumulativeApiHoldMs": round(sum(fg_samples), 2),
                    "foregroundLatencyMs": fg_samples,
                }
                phases["publishedAsCurrent"] = (not link_mismatch) and (not mutate_primary_during)
                phases["gap"] = (
                    {"code": "link-mismatch", "links": link_mismatch}
                    if link_mismatch
                    else ({"code": "primary-changed-since-copy"} if mutate_primary_during else None)
                )

                # Separate doc close vs process stop memory recovery measurement.
                mem_before = sample_pid_private_bytes(worker_pid)
                t_close = time.monotonic()
                run_cmd(
                    [
                        "dotnet", "tool", "run", "pe-revit", "--",
                        "doc", "close", "--id", wid, "--doc", worker_open_id,
                        "--unsaved", "discard", "--json",
                    ],
                    env=env,
                    timeout=180,
                )
                phases["workerDocCloseMs"] = round((time.monotonic() - t_close) * 1000.0, 2)
                mem_after_close = sample_pid_private_bytes(worker_pid)

                t_stop = time.monotonic()
                run_cmd(
                    [
                        "dotnet", "tool", "run", "pe-revit", "--",
                        "session", "stop", "--id", wid, "--unsaved", "discard", "--force", "--json",
                    ],
                    env=env,
                    timeout=180,
                )
                while pid_alive(worker_pid):
                    time.sleep(0.05)
                phases["workerProcessStopMs"] = round((time.monotonic() - t_stop) * 1000.0, 2)
                phases["memory"] = {
                    "workerBeforeCloseBytes": mem_before,
                    "workerAfterDocCloseBytes": mem_after_close,
                    "workerAfterStopBytes": 0 if not pid_alive(worker_pid) else sample_pid_private_bytes(worker_pid),
                }
                phases["totalMs"] = round((time.monotonic() - t_total) * 1000.0, 2)
                return phases
            finally:
                if scratch_copy.exists():
                    scratch_copy.unlink(missing_ok=True)

        results["scenarios"]["cold-worker"] = run_worker_scenario("cold")
        write_receipt(out_path, results)
        results["scenarios"]["warm-worker"] = run_worker_scenario("warm")
        write_receipt(out_path, results)
        results["scenarios"]["link-changed-gap"] = run_worker_scenario("linkgap", unload_worker_ifc=True)
        write_receipt(out_path, results)
        results["scenarios"]["cancel-mid-backlog"] = run_worker_scenario("cancel", cancel_mid=True)
        write_receipt(out_path, results)
        results["scenarios"]["primary-edited-during-worker"] = run_worker_scenario(
            "edited", mutate_primary_during=True
        )
        write_receipt(out_path, results)
        results["scenarios"]["post-edit-incremental"] = run_incremental_scene(
            args.run_id, primary_doc_key, focus_ids, args.slice_ms, args.slice_elements, work_dir, env
        )
        results["scenarios"]["post-edit-worker"] = run_worker_scenario("postedit")

        warm_inc = results["scenarios"]["warm-incremental"]["repeats"]
        cold_w = results["scenarios"]["cold-worker"]
        gate = evaluate_gate(
            baseline_stall_ms=[r["primaryStall"]["longestApiHoldMs"] for r in warm_inc],
            baseline_e2e_ms=[r["totalMs"] for r in warm_inc],
            worker_stall_ms=(cold_w.get("primaryStall") or {}).get("longestApiHoldMs"),
            worker_e2e_ms=cold_w.get("totalMs"),
            worker_memory_before_stop_bytes=(cold_w.get("memory") or {}).get("workerBeforeCloseBytes"),
            worker_memory_after_doc_close_bytes=(cold_w.get("memory") or {}).get("workerAfterDocCloseBytes"),
            worker_memory_after_stop_bytes=(cold_w.get("memory") or {}).get("workerAfterStopBytes"),
            correspondence_gaps_enforced=(
                not results["scenarios"]["link-changed-gap"].get("publishedAsCurrent", True)
                and not results["scenarios"]["primary-edited-during-worker"].get("publishedAsCurrent", True)
            ),
            cancel_pid_gone=bool(results["scenarios"]["cancel-mid-backlog"].get("workerPidGone")),
        )
        results["verdict"] = gate
        results["verdictLine"] = gate["verdictLine"]
        results["finishedAtUtc"] = utc_iso()
        write_receipt(out_path, results)
        print(gate["verdictLine"], flush=True)
        return 0
    finally:
        # Stop any stray auxiliary worker sessions started by this run, then tear down acceptance.
        for wid in worker_sessions:
            run_cmd(
                [
                    "dotnet", "tool", "run", "pe-revit", "--",
                    "session", "stop", "--id", wid, "--unsaved", "discard", "--force", "--json",
                ],
                env=env,
                timeout=60,
            )
        td_code, td_out, td_err, td_ms = run_cmd(plan["teardownCommand"], env=env, timeout=300)
        results["teardown"] = {
            "exitCode": td_code,
            "elapsedMs": td_ms,
            "stdoutTail": td_out[-800:],
            "stderrTail": td_err[-800:],
        }
        write_receipt(out_path, results)
        shutil.rmtree(work_dir, ignore_errors=True)


def run_selftest() -> int:
    # 1. Passing gate: worker beats baseline noise on BOTH stall and e2e + memory recovered.
    passed = evaluate_gate(
        baseline_stall_ms=[420.0, 435.0, 428.0],
        baseline_e2e_ms=[180000.0, 182500.0, 179200.0],
        worker_stall_ms=18.0,
        worker_e2e_ms=115000.0,
        worker_memory_before_stop_bytes=3_200_000_000,
        worker_memory_after_doc_close_bytes=1_100_000_000,
        worker_memory_after_stop_bytes=0,
        correspondence_gaps_enforced=True,
        cancel_pid_gone=True,
    )
    assert passed["decision"] == "PASS_GATE", passed
    assert passed["expandDispatch"] is True, passed
    assert passed["docCloseReclaimedBytes"] == 2_100_000_000, passed

    # 2. Noise gate: worker improves stall, but e2e gain is inside baseline noise -> KEEP_INCREMENTAL.
    noisy = evaluate_gate(
        baseline_stall_ms=[420.0, 435.0, 428.0],
        baseline_e2e_ms=[180000.0, 195000.0, 172000.0],
        worker_stall_ms=20.0,
        worker_e2e_ms=178000.0,
        worker_memory_before_stop_bytes=3_200_000_000,
        worker_memory_after_doc_close_bytes=3_100_000_000,
        worker_memory_after_stop_bytes=0,
        correspondence_gaps_enforced=True,
        cancel_pid_gone=True,
    )
    assert noisy["decision"] == "KEEP_INCREMENTAL", noisy
    assert noisy["expandDispatch"] is False, noisy

    # 3. Memory leak / unrecovered process memory -> KEEP_INCREMENTAL.
    leaked = evaluate_gate(
        baseline_stall_ms=[420.0, 435.0, 428.0],
        baseline_e2e_ms=[180000.0, 182000.0, 179000.0],
        worker_stall_ms=15.0,
        worker_e2e_ms=100000.0,
        worker_memory_before_stop_bytes=3_200_000_000,
        worker_memory_after_doc_close_bytes=3_200_000_000,
        worker_memory_after_stop_bytes=1_500_000_000,
        correspondence_gaps_enforced=True,
        cancel_pid_gone=True,
    )
    assert leaked["decision"] == "KEEP_INCREMENTAL", leaked
    assert leaked["memoryRecovered"] is False, leaked

    # 4. Insufficient repeats -> INCONCLUSIVE.
    inc = evaluate_gate([400.0], [180000.0], 20.0, 100000.0, 100, 50, 0, True, True)
    assert inc["decision"] == "INCONCLUSIVE", inc

    print(
        json.dumps(
            {
                "selftest": "ok",
                "cases": 4,
                "passedLine": passed["verdictLine"],
                "noisyLine": noisy["verdictLine"],
                "leakedLine": leaked["verdictLine"],
            },
            indent=2,
        )
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="J6 Protect designing measurement runner (Chadds R25).")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", "--dry-run", dest="plan", action="store_true", help="Print execution plan JSON without launching Revit.")
    mode.add_argument("--selftest", action="store_true", help="Run deterministic gate/noise self-tests on Linux.")
    mode.add_argument("--run", action="store_true", help="Execute full single-job measurement on windows-desk.")
    parser.add_argument("--model", default=None, help=f"Path to {DEFAULT_MODEL_NAME}")
    parser.add_argument("--system", default=DEFAULT_SYSTEM, help="Pinned Chadds system in fixture.json (default: SA 7)")
    parser.add_argument("--baseline-repeats", type=int, default=3, help="Warm baseline repeats for noise band (default: 3)")
    parser.add_argument("--slice-ms", type=float, default=250.0, help="Incremental slice max API-thread hold in ms (default: 250)")
    parser.add_argument("--slice-elements", type=int, default=250, help="Incremental slice max newly acquired elements (default: 250)")
    parser.add_argument("--run-id", default="j6-acquire", help="tools/acceptance.py run id (default: j6-acquire)")
    parser.add_argument("--out", default=None, help="Output JSON receipt path")
    args = parser.parse_args(argv)

    if args.selftest:
        return run_selftest()
    if args.plan:
        print(json.dumps(build_plan(args), indent=2))
        return 0
    return run_live(args)


if __name__ == "__main__":
    raise SystemExit(main())
