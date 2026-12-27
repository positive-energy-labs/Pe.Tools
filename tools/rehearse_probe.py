"""J1 rehearsal probe: plan the Windows drive, run it, and judge it from saved artifacts, never from an exit code.

    python tools/rehearse_probe.py --plan                                  print the Windows execution plan for Arms 1-5
    python tools/rehearse_probe.py nunit --run <id> [--out DIR]            Arms 1A, 1B-synthetic, 2, 3, 4 in one bundled pe-revit test
    python tools/rehearse_probe.py ex1 --run <id> [--model PATH] [--out DIR]
                                                                           Arm 1B: Chadds EX 1 cap 11620957:1 on A/B/C copies
    python tools/rehearse_probe.py worker --run <id> --worker-id <id> [--model PATH] [--out DIR]
                                                                           Arm 5: 3 options on a warm detached worker vs in place
    python tools/rehearse_probe.py check <artifact_dir>                    strict verdict -> <dir>/verdict.json; exit 0 only on PASS

Spec: crusade living-project-20261217 wave1-rehearse-prep.md §6.2. The NUnit fixtures live in
dotnet/Pe.Revit.Tests/Proofs/Rehearsal and write arm-<name>.json into the folder named by PE_REHEARSE_PROBE_OUT
(or the pointer file %TEMP%/pe-rehearse-probe.out this script writes, in case pe-revit test does not pass the env on).
Every live verb tears down in `finally` and then runs `check`; its exit code is the check's. Off Windows each live verb
prints one NEEDS {"capability":"windows",...} line and exits 5.

Artifact folder (default .artifacts/rehearse/<run>):
    run.json        {run, verb, commit, dispatched_utc, ended_utc, exit_code, arms: [names]}
    arm-<name>.json one per arm: status, error, swallowed_exceptions, try_swallow_detected, timings{dispatch_ms,
                    startup_ms, model_open_ms, actual_work_ms, ...}, memory{private_bytes_before, private_bytes_after, ...},
                    counters{...}, plus the arm's own evidence (stages, parity, cases, mutations, iterations, options)
    teardown.json   {clean, surviving_pids, ...}
    commands.jsonl  every subprocess: argv, start, end, exitCode
The checker's reason codes are REASONS below; tools/rehearse_probe_selftest.py proves each one rejects.
"""

from __future__ import annotations

import datetime
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
CHECKOUT = HERE.parent
TEST_PROJECT = "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj"
TEST_MATCH = "*Pe.Revit.Tests.Rehearsal.*"
POINTER = Path(tempfile.gettempdir()) / "pe-rehearse-probe.out"
CHADDS = ".artifacts/revit/detached/MEP_YoramLePairArchitects_ChaddsFord_R25_standalone_20261019.rvt"
EX1_END = "11620957:1"
EX1_SYSTEM = 10163824
NUNIT_ARMS = ["1a-placement", "1b-synthetic", "2-borrow", "3-delta", "4-dirty-loop"]
STAGES = ("A", "B", "C")
TIMING = ("dispatch_ms", "startup_ms", "model_open_ms", "actual_work_ms")
SYSTEM_FIELDS = ("is_well_connected", "flow_cfm", "sections_count", "critical_path", "pressure_loss_critical_path_inwg", "sections")
REASONS = {
    "unreadable-artifact": "run.json, teardown.json or an arm file is missing or not JSON",
    "missing-arm": "an arm run.json lists has no arm file",
    "arm-refused": "an arm (or anything inside it) reports error, refused, gap or a refusal, whatever the exit code",
    "swallowed-exception": "an arm swallowed an exception or does not declare that it swallowed none",
    "missing-counter": "a required element, fitting, connector, ownership or RAM counter is absent",
    "missing-timing": "dispatch, startup, model-open or actual-work time is absent, negative or not a number",
    "collapsed-timing": "the separate timings are one number copied (not measured separately)",
    "uncleaned-helper": "teardown not clean, a surviving PID, or no teardown receipt",
    "missing-positive-control": "Arm 2's committed edit did not read as owned",
    "unconfirmed-rollback": "a rehearsal stage left residue, lost a user edit or left a phantom obstacle",
    "model-mismatch": "the compared copies did not start from the same bytes",
    "missing-harm-verdict": "an Arm 1B stage has no DuctSystemHarm verdict",
    "missing-system-fields": "an Arm 1B stage lacks a MechanicalSystem field (read or recorded exception)",
    "missing-cancel-check": "Arm 5 did not check cancellation",
    "missing-post-shutdown-memory": "Arm 5 did not measure memory after the worker shut down",
}


# ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────────


def utc() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def ms_between(a: str | None, b: str | None) -> float | None:
    try:
        return (datetime.datetime.fromisoformat(b) - datetime.datetime.fromisoformat(a)).total_seconds() * 1000  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def finite(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def dig(obj: Any, path: str) -> Any:
    for key in path.split("."):
        if not isinstance(obj, dict) or key not in obj:
            return None
        obj = obj[key]
    return obj


def is_exception(v: Any) -> bool:
    return isinstance(v, dict) and set(v) == {"exception"}


def refusals(obj: Any, where: str) -> list[str]:
    """Refusals anywhere in a saved body (the j0_check idiom), including JSON strings the recorder kept."""
    found: list[str] = []
    if isinstance(obj, str) and obj[:1] in "{[":
        try:
            obj = json.loads(obj)
        except json.JSONDecodeError:
            return found
    if isinstance(obj, dict):
        status = obj.get("status")
        if isinstance(status, str) and status.lower() in ("refused", "gap", "error", "failed"):
            found.append(f"{where}: status {status!r}{' (' + str(obj.get('error') or obj.get('reason')) + ')' if obj.get('error') or obj.get('reason') else ''}")
        if obj.get("kind") == "refused" or obj.get("outcome") == "refused":
            found.append(f"{where}: refused ({obj.get('code') or obj.get('reason')})")
        for key in ("refusal", "route_refusal", "error"):
            if obj.get(key) not in (None, "", []):
                found.append(f"{where}.{key}: {str(obj[key])[:160]}")
        for k, v in obj.items():
            if k in ("exceptions_captured", "cancel_receipt"):  # native exceptions and the deliberate cancel are evidence
                continue
            found += refusals(v, f"{where}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            found += refusals(v, f"{where}[{i}]")
    return found


def harm_of(before: dict, after: dict) -> dict:
    """Mirror of dotnet/Pe.Shared.RevitData/Ducts/DuctSystemHarm.cs:8-19 for script-side dumps (a Pea script cannot
    reference it): a heal that leaves a well-connected system not well connected, or adds a 0 cfm section, harms it."""
    def zero(s: dict) -> bool:
        return finite(s.get("flow_cfm")) and s["flow_cfm"] <= 0

    def whole(d: dict) -> bool:
        return not is_exception(d.get("is_well_connected")) and not is_exception(d.get("sections_count")) and all(
            not is_exception(s.get("flow_cfm")) for s in d.get("sections") or [])
    harms = []
    if before.get("is_well_connected") is True and after.get("is_well_connected") is False:
        harms.append("not well connected")
    dead = [s.get("number") for s in after.get("sections") or [] if zero(s)]
    if len(dead) > sum(1 for s in before.get("sections") or [] if zero(s)):
        harms.append("0 cfm section " + ", ".join(map(str, dead)))
    reason = f"would leave {after.get('name')} with no way for its air: {'; '.join(harms)}" if harms else None
    return {"fired": bool(harms), "reason": reason, "inputs_complete": whole(before) and whole(after), "source": "python mirror of DuctSystemHarm.Of"}


def load_json(path: Path, problems: list[dict], code: str = "unreadable-artifact") -> Any:
    try:
        body = json.loads(path.read_text(encoding="utf8"))
    except (OSError, json.JSONDecodeError) as error:
        problems.append({"code": code, "detail": f"{path.name}: {type(error).__name__}"})
        return None
    return body


# ── The judge ────────────────────────────────────────────────────────────────────────────────────────


def check(root: Path) -> dict[str, Any]:
    p: list[dict] = []

    def bad(code: str, detail: str) -> None:
        assert code in REASONS, code
        p.append({"code": code, "detail": detail})

    run = load_json(root / "run.json", p) or {}
    arms = run.get("arms") or []
    if not arms:
        bad("missing-arm", "run.json lists no arms")
    teardown = load_json(root / "teardown.json", p)
    if teardown is None:
        bad("uncleaned-helper", "no teardown receipt")
    else:
        if teardown.get("clean") is not True:
            bad("uncleaned-helper", f"teardown.clean is {teardown.get('clean')!r}")
        if teardown.get("surviving_pids"):
            bad("uncleaned-helper", f"surviving PIDs {teardown['surviving_pids']}")
        if not isinstance(teardown.get("surviving_pids"), list):
            bad("uncleaned-helper", "teardown does not list surviving_pids")

    for name in arms:
        path = root / f"arm-{name}.json"
        if not path.exists():
            bad("missing-arm", f"arm-{name}.json is absent")
            continue
        arm = load_json(path, p)
        if not isinstance(arm, dict):
            continue
        judge_arm(name, arm, bad)

    return {"verdict": "REJECT" if p else "PASS", "problems": p, "codes": sorted({x["code"] for x in p}),
            "process_exit_code": run.get("exit_code"), "arms": arms}


def judge_arm(name: str, arm: dict, bad: Callable[[str, str], None]) -> None:
    where = f"arm {name}"
    # 1. Refusals, errors and gaps, wherever they sit, whatever the process said.
    if arm.get("status") != "measured":
        bad("arm-refused", f"{where}: status {arm.get('status')!r}, error {arm.get('error')!r}")
    for hit in refusals({k: v for k, v in arm.items() if k != "status"}, where):
        bad("arm-refused", hit)
    # 2. Nothing swallowed, and it must be declared.
    if arm.get("swallowed_exceptions") != 0:
        bad("swallowed-exception", f"{where}: swallowed_exceptions {arm.get('swallowed_exceptions')!r}")
    if arm.get("try_swallow_detected") is not False:
        bad("swallowed-exception", f"{where}: try_swallow_detected {arm.get('try_swallow_detected')!r}")
    # 3. Counters, including RAM.
    memory = arm.get("memory") or {}
    for key in ("private_bytes_before", "private_bytes_after"):
        if not (finite(memory.get(key)) and memory[key] > 0):
            bad("missing-counter", f"{where}: memory.{key} {memory.get(key)!r}")
    counters = arm.get("counters") or {}

    def need(obj: dict, keys: tuple, label: str, positive: bool = False) -> None:
        for key in keys:
            v = obj.get(key)
            if not finite(v) or v < 0 or (positive and v <= 0):
                bad("missing-counter", f"{where}: {label}{key} {v!r}")
    # 4. Separate timings.
    timings = arm.get("timings") or {}
    values = [timings.get(k) for k in TIMING]
    for k, v in zip(TIMING, values):
        if not finite(v) or v < 0:
            bad("missing-timing", f"{where}: timings.{k} {v!r}")
    if all(finite(v) for v in values) and len(set(values)) == 1 and timings.get("collapsed") is not False:
        bad("collapsed-timing", f"{where}: {', '.join(TIMING)} are all {values[0]}")
    if timings.get("collapsed") is True:
        bad("collapsed-timing", f"{where}: timings.collapsed is true")

    if name.startswith("1"):
        stages = arm.get("stages") or {}
        for s in STAGES:
            stage = stages.get(s)
            if not isinstance(stage, dict):
                bad("missing-counter", f"{where}: stage {s} absent")
                continue
            need(stage.get("counters") or {}, ("elements", "fittings", "connectors"), f"stage {s} counters.", )
            # 7. A and B must restore their copy exactly.
            if s != "C" and stage.get("restored_clean") is not True:
                bad("unconfirmed-rollback", f"{where}: stage {s} restored_clean {stage.get('restored_clean')!r}")
            if name.startswith("1b"):
                # 9. Harm verdict and every system field, at every stage.
                harm = stage.get("harm")
                if not isinstance(harm, dict) or not isinstance(harm.get("fired"), bool):
                    bad("missing-harm-verdict", f"{where}: stage {s} harm {harm!r}")
                system = stage.get("ex_system")
                missing = [f for f in SYSTEM_FIELDS if not isinstance(system, dict) or f not in system]
                if missing:
                    bad("missing-system-fields", f"{where}: stage {s} ex_system lacks {missing}")
        # 8. One starting byte image.
        hashes = [dig(stages, f"{s}.model_sha256") for s in STAGES]
        if not all(isinstance(h, str) and re.fullmatch(r"[0-9a-fA-F]{64}", h) for h in hashes) or len({h.lower() for h in hashes if isinstance(h, str)}) != 1:
            bad("model-mismatch", f"{where}: model_sha256 A/B/C {hashes}")
    elif name == "2-borrow":
        need(counters, ("ownership_census", "scanned"), "counters.", positive=True)
        if not finite(dig(arm, "baseline.owned_count")):
            bad("missing-counter", f"{where}: baseline.owned_count absent")
        if not arm.get("cases"):
            bad("missing-counter", f"{where}: no sub-cases recorded")
        # 6. The census must see a committed edit, or it proves nothing.
        owned = dig(arm, "positive_control.owned_count")
        if not finite(owned) or owned <= 0:
            bad("missing-positive-control", f"{where}: positive_control.owned_count {owned!r}")
    elif name == "3-delta":
        need(counters, ("elements",), "counters.", positive=True)
        if not arm.get("mutations"):
            bad("missing-counter", f"{where}: no mutations recorded")
    elif name == "4-dirty-loop":
        need(counters, ("iterations", "elements"), "counters.", positive=True)
        rows = arm.get("iterations") or []
        if len(rows) != 20 or counters.get("iterations") != 20:
            bad("missing-counter", f"{where}: {len(rows)} iterations recorded, 20 required")
        for row in rows:
            need(row, ("private_bytes", "managed_bytes", "ms"), f"iteration {row.get('i')} ", positive=False)
        if arm.get("restored_clean") is not True:
            bad("unconfirmed-rollback", f"{where}: restored_clean {arm.get('restored_clean')!r}")
        for key in ("lost_user_edits", "phantom_obstacles"):
            if arm.get(key) != 0:
                bad("unconfirmed-rollback", f"{where}: {key} {arm.get(key)!r}")
    elif name == "5-worker":
        need(counters, ("options",), "counters.", positive=True)
        if counters.get("options") != 3:
            bad("missing-counter", f"{where}: counters.options {counters.get('options')!r}, 3 required")
        need(timings, ("option_1_ms", "option_2_ms", "option_3_ms", "shutdown_ms"), "timings.")
        # 10. Cancellation and post-shutdown memory.
        cancel = arm.get("cancellation") or {}
        if cancel.get("checked") is not True or not isinstance(cancel.get("clean"), bool) or not finite(timings.get("cancel_ms")):
            bad("missing-cancel-check", f"{where}: cancellation {cancel!r}, cancel_ms {timings.get('cancel_ms')!r}")
        elif cancel.get("clean") is not True:
            bad("unconfirmed-rollback", f"{where}: cancelled option left the worker document changed")
        if not finite(memory.get("post_shutdown_private_bytes")):
            bad("missing-post-shutdown-memory", f"{where}: memory.post_shutdown_private_bytes {memory.get('post_shutdown_private_bytes')!r}")
        if dig(arm, "worker_teardown.stopped") is not True or dig(arm, "worker_teardown.surviving_pids"):
            bad("uncleaned-helper", f"{where}: worker_teardown {arm.get('worker_teardown')!r}")
        hashes = [dig(arm, "models.in_place_sha256"), dig(arm, "models.worker_sha256")]
        if not all(isinstance(h, str) and len(h) == 64 for h in hashes) or hashes[0] != hashes[1]:
            bad("model-mismatch", f"{where}: in-place vs worker model_sha256 {hashes}")


# ── Recording live drives ────────────────────────────────────────────────────────────────────────────


def needs(argv: list[str]) -> int:
    print("NEEDS " + json.dumps({"capability": "windows", "ref": "HEAD", "argv": argv}), flush=True)
    return 5


def commit() -> str:
    r = subprocess.run(["git", "rev-parse", "HEAD"], cwd=CHECKOUT, capture_output=True, text=True, check=False)
    return r.stdout.strip()


def option(args: list[str], name: str, default: str | None = None) -> str | None:
    return args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) else default


def chadds(args: list[str]) -> Path:
    """--model, else the Chadds copy in the main checkout's ignored artifacts (where acceptance.py keeps it)."""
    if given := option(args, "--model"):
        model = Path(given)
    else:
        common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=CHECKOUT,
                                capture_output=True, text=True, check=False).stdout.strip()
        model = (Path(common).parent if common else CHECKOUT) / CHADDS
    if not model.is_file():
        sys.exit(f"No Chadds model at {model}; pass --model PATH")
    return model.resolve()


def out_dir(args: list[str], run: str) -> Path:
    root = Path(option(args, "--out") or CHECKOUT / ".artifacts" / "rehearse" / run).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def write(root: Path, rel: str, body: Any) -> None:
    (root / rel).parent.mkdir(parents=True, exist_ok=True)
    (root / rel).write_text(json.dumps(body, indent=1), encoding="utf8")


def record(root: Path, argv: list[str], timeout: int = 3600, cwd: Path = CHECKOUT, env: dict | None = None) -> dict:
    """Runs one command, appends it to commands.jsonl, and returns its record (stdout kept whole on disk)."""
    started = utc()
    try:
        r = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, check=False,
                           env={**os.environ, **(env or {})})
        code, stdout, stderr = r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired as error:
        code, stdout, stderr = -9, str(error.stdout or ""), f"timeout after {timeout}s"
    row = {"argv": argv, "start": started, "end": utc(), "exitCode": code}
    log = root / "logs" / f"{len(list((root / 'logs').glob('*.log'))) if (root / 'logs').exists() else 0:03d}.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(f"$ {' '.join(argv)}\n--- stdout\n{stdout}\n--- stderr\n{stderr}", encoding="utf8")
    row["log"] = str(log)
    with (root / "commands.jsonl").open("a", encoding="utf8") as f:
        f.write(json.dumps(row) + "\n")
    row["stdout"], row["stderr"] = stdout, stderr
    return row


def span(row: dict) -> float | None:
    return ms_between(row.get("start"), row.get("end"))


def last_json(text: str) -> Any:
    for start in [i for i, ch in enumerate(text) if ch == "{"]:
        try:
            return json.loads(text[start:])
        except json.JSONDecodeError:
            continue
    return None


def find_marked(obj: Any, marker: str = "rehearse") -> dict | None:
    """The script's result wherever the envelope put it: an object carrying `rehearse`, or a JSON string of one."""
    if isinstance(obj, str) and obj[:1] == "{":
        try:
            obj = json.loads(obj)
        except json.JSONDecodeError:
            return None
    if isinstance(obj, dict):
        if marker in obj:
            return obj
        for v in obj.values():
            if (hit := find_marked(v, marker)) is not None:
                return hit
    if isinstance(obj, list):
        for v in obj:
            if (hit := find_marked(v, marker)) is not None:
                return hit
    return None


def revit_pids() -> set[int]:
    if os.name != "nt":
        return set()
    r = subprocess.run(["dotnet", "tool", "run", "pe-revit", "--", "session", "list", "--json"],
                       cwd=CHECKOUT, capture_output=True, text=True, check=False)
    if r.returncode != 0:
        return set()
    try:
        rows = json.loads(r.stdout)
    except json.JSONDecodeError:
        return set()
    if not isinstance(rows, list):
        return set()
    return {
        pid
        for row in rows
        if isinstance(row, dict)
        and str(row.get("state") or "").lower() not in ("stopped", "failed")
        and isinstance((row.get("process") or {}).get("pid"), int)
        and (pid := row["process"]["pid"]) > 0
    }


def private_bytes(pids: set[int]) -> int | None:
    if os.name != "nt":
        return None
    if not pids:
        return 0
    ids = ",".join(map(str, sorted(pids)))
    r = subprocess.run(["powershell", "-NoProfile", "-Command",
                        f"(Get-Process -Id {ids} -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum"],
                       capture_output=True, text=True, check=False)
    return int(r.stdout.strip() or 0) if r.stdout.strip().isdigit() else None


def finish(root: Path, run: dict) -> int:
    run["ended_utc"] = utc()
    write(root, "run.json", run)
    verdict = check(root)
    write(root, "verdict.json", verdict)
    print(json.dumps(verdict, indent=1))
    return 0 if verdict["verdict"] == "PASS" else 1


# ── nunit: Arms 1A, 1B-synthetic, 2, 3, 4 ─────────────────────────────────────────────────────────────


def nunit(args: list[str]) -> int:
    run_id = option(args, "--run") or sys.exit("nunit needs --run <id>")
    if os.name != "nt":
        return needs(["python", "tools/rehearse_probe.py", "nunit", *args])
    root = out_dir(args, run_id)
    run = {"run": run_id, "verb": "nunit", "commit": commit(), "dispatched_utc": utc(), "arms": NUNIT_ARMS}
    write(root, "run.json", run)
    before = revit_pids()
    POINTER.write_text(str(root), encoding="utf8")
    argv = ["dotnet", "tool", "run", "pe-revit", "--", "test", "--project", TEST_PROJECT, "--year", "2025",
            "--match", TEST_MATCH, "--timeout-sec", "10800", "--json"]
    result: dict = {}
    try:
        result = record(root, argv, timeout=4 * 3600, env={"PE_REHEARSE_PROBE_OUT": str(root)})
        run["exit_code"] = result["exitCode"]
    finally:
        POINTER.unlink(missing_ok=True)
        after = revit_pids()
        surviving = sorted(after - before)
        write(root, "teardown.json", {"clean": not surviving and not POINTER.exists(), "surviving_pids": surviving,
                                      "revit_before": sorted(before), "revit_after": sorted(after),
                                      "pointer_removed": not POINTER.exists(), "test_exit_code": result.get("exitCode")})
    # Launcher-side timings: dispatch = command start -> Revit process start; startup = Revit start -> first arm start.
    arms = {name: json.loads((root / f"arm-{name}.json").read_text(encoding="utf8"))
            for name in NUNIT_ARMS if (root / f"arm-{name}.json").exists()}
    first = min((dig(a, "timings.arm_started_utc") for a in arms.values() if dig(a, "timings.arm_started_utc")), default=None)
    for name, arm in arms.items():
        process = dig(arm, "timings.revit_process_start_utc")
        arm["timings"]["dispatch_ms"] = ms_between(result.get("start"), process)
        arm["timings"]["startup_ms"] = ms_between(process, first)
        arm["timings"]["bundled"] = "one pe-revit test run: dispatch and startup are shared by every arm in it"
        write(root, f"arm-{name}.json", arm)
    return finish(root, run)


# ── ex1: Arm 1B on the Chadds model ───────────────────────────────────────────────────────────────────

# The stage script owns its transaction boundaries. Reads never swallow: a throw is kept as
# {"exception": "Type: message"}. The cap mirrors DuctHealer.Cap (private there), as the NUnit harness does.
EX1_SCRIPT = r'''
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;

// J1 Arm 1B · Chadds EX 1, stage __STAGE__ (tools/rehearse_probe.py ex1). Disposable copy only.
const string Stage = "__STAGE__";
const long Owner = __OWNER__;
const int ConnectorId = __CONNECTOR__;
var errors = new List<Dictionary<string, object>>();
var times = new Dictionary<string, double>();
object Read(string field, Func<object> read) {
    try { return read(); }
    catch (Exception ex) {
        errors.Add(new Dictionary<string, object> { ["field"] = field, ["type"] = ex.GetType().FullName, ["message"] = ex.Message });
        return new Dictionary<string, object> { ["exception"] = ex.GetType().FullName + ": " + ex.Message };
    }
}
void Time(string key, Action act) {
    var w = Stopwatch.StartNew();
    act();
    times[key] = (times.TryGetValue(key, out var v) ? v : 0) + w.Elapsed.TotalMilliseconds;
}
long PrivateBytes() { using var p = Process.GetCurrentProcess(); p.Refresh(); return p.PrivateMemorySize64; }
IEnumerable<Connector> Hvac(Element e) {
    var m = e is MEPCurve c ? c.ConnectorManager : (e as FamilyInstance)?.MEPModel?.ConnectorManager;
    return m == null ? Enumerable.Empty<Connector>() : m.Connectors.Cast<Connector>()
        .Where(x => x.Domain == Domain.DomainHvac && (x.ConnectorType == ConnectorType.End || x.ConnectorType == ConnectorType.Curve));
}
Connector End() => Hvac(doc.GetElement(new ElementId(Owner))).First(c => c.Id == ConnectorId);
double Cfm(double v) => Math.Round(UnitUtils.ConvertFromInternalUnits(v, UnitTypeId.CubicFeetPerMinute), 1);
double InWg(double v) => Math.Round(UnitUtils.ConvertFromInternalUnits(v, UnitTypeId.InchesOfWater60DegreesFahrenheit), 5);
Dictionary<string, object> Dump(MechanicalSystem m) {
    var count = Read("sections_count", () => m.SectionsCount);
    var sections = new List<object>();
    if (count is int n)
        for (var i = 0; i < n; i++) {
            var k = i;
            MEPSection s = null;
            var got = Read($"section[{k}]", () => (s = m.GetSectionByIndex(k)) == null ? "null" : "ok");
            if (s == null) { sections.Add(new Dictionary<string, object> { ["index"] = k, ["section"] = got }); continue; }
            sections.Add(new Dictionary<string, object> {
                ["index"] = k, ["number"] = Read($"section[{k}].number", () => s.Number),
                ["flow_cfm"] = Read($"section[{k}].flow", () => Cfm(s.Flow)),
                ["total_pressure_loss_inwg"] = Read($"section[{k}].loss", () => InWg(s.TotalPressureLoss)),
                ["element_ids"] = Read($"section[{k}].ids", () => s.GetElementIds().Select(x => x.Value).OrderBy(x => x).ToList())
            });
        }
    var network = m.DuctNetwork.Cast<Element>().ToList();
    return new Dictionary<string, object> {
        ["id"] = m.Id.Value, ["name"] = Read("name", () => m.Name),
        ["is_well_connected"] = Read("is_well_connected", () => m.IsWellConnected),
        ["flow_cfm"] = Read("flow", () => Cfm(m.GetFlow())),
        ["sections_count"] = count,
        ["critical_path"] = Read("critical_path", () => m.GetCriticalPathSectionNumbers().ToList()),
        ["pressure_loss_critical_path_inwg"] = Read("critical_loss", () => InWg(m.PressureLossOfCriticalPath)),
        ["base_equipment_id"] = Read("base_equipment", () => m.BaseEquipment?.Id.Value),
        ["sections"] = sections,
        ["counters"] = new Dictionary<string, object> {
            ["elements"] = network.Count,
            ["fittings"] = network.Count(e => e.Category?.Id.Value == (long)BuiltInCategory.OST_DuctFitting),
            ["connectors"] = network.Sum(e => Hvac(e).Count())
        }
    };
}
Dictionary<string, object> Port(Connector c) => new Dictionary<string, object> {
    ["owner"] = c.Owner.Id.Value, ["id"] = c.Id, ["origin"] = new[] { c.Origin.X, c.Origin.Y, c.Origin.Z },
    ["is_connected"] = Read("end.is_connected", () => c.IsConnected),
    ["partners"] = Read("end.partners", () => c.AllRefs.Cast<Connector>().Where(r => r.Owner.Id != c.Owner.Id)
        .Select(r => r.Owner.Id.Value + ":" + r.Id).OrderBy(x => x).ToList()),
    ["flow_cfm"] = Read("end.flow", () => Cfm(c.Flow)),
    ["pressure_drop_inwg"] = Read("end.pressure_drop", () => InWg(c.PressureDrop)),
    ["system_id"] = Read("end.system", () => c.MEPSystem?.Id.Value)
};
var systemId = End().MEPSystem?.Id ?? throw new InvalidOperationException("the end has no system");
Dictionary<string, object> Snap() => new Dictionary<string, object> {
    ["system"] = doc.GetElement(systemId) is MechanicalSystem m ? Dump(m) : new Dictionary<string, object> { ["exception"] = "system gone" },
    ["end"] = Port(End())
};
void Cap(Connector end) {
    var type = (DuctType)doc.GetElement(((Duct)end.Owner).GetTypeId());
    var symbol = (FamilySymbol)doc.GetElement(type.RoutingPreferenceManager.GetRule(RoutingPreferenceRuleGroupType.Caps, 0).MEPPartId);
    if (!symbol.IsActive) { symbol.Activate(); doc.Regenerate(); }
    var cap = doc.Create.NewFamilyInstance(end.Origin, symbol, StructuralType.NonStructural);
    doc.Regenerate();
    var cc = Hvac(cap).First();
    var want = end.CoordinateSystem.BasisZ.Negate();
    var dot = want.DotProduct(cc.CoordinateSystem.BasisZ);
    if (dot < 0.9999) {
        var axis = cc.CoordinateSystem.BasisZ.CrossProduct(want);
        if (axis.GetLength() < 1e-6) axis = cc.CoordinateSystem.BasisX;
        ElementTransformUtils.RotateElement(doc, cap.Id, Line.CreateUnbound(end.Origin, axis.Normalize()), Math.Acos(Math.Max(-1, Math.Min(1, dot))));
        doc.Regenerate();
    }
    foreach (var name in new[] { "Duct Radius", "Duct Diameter" })
        if (cap.LookupParameter(name) is Parameter p && !p.IsReadOnly && p.StorageType == StorageType.Double)
            p.Set(name == "Duct Radius" ? end.Radius : end.Radius * 2);
    doc.Regenerate();
    Hvac(cap).First().ConnectTo(end);
    doc.Regenerate();
}
// Bespoke edit (a script's own change to an existing element) plus the cap DuctHealer proposed.
void Mutate() {
    var owner = doc.GetElement(new ElementId(Owner));
    owner.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("PE rehearsal bespoke edit");
    Cap(End());
}
var bytesBefore = PrivateBytes();
var modifiedBefore = doc.IsModified;
var before = Snap();
Dictionary<string, object> after = null;
var statuses = new Dictionary<string, object>();
var work = Stopwatch.StartNew();
if (Stage == "A") {
    using var tx = new Transaction(doc, "PE rehearsal stage A");
    statuses["transaction_start"] = tx.Start().ToString();
    using var sub = new SubTransaction(doc);
    statuses["sub_start"] = sub.Start().ToString();
    Time("mutate_ms", Mutate);
    Time("regenerate_ms", doc.Regenerate);
    after = Snap();
    Time("rollback_ms", () => { statuses["sub_rollback"] = sub.RollBack().ToString(); statuses["transaction_rollback"] = tx.RollBack().ToString(); });
} else if (Stage == "B") {
    using var group = new TransactionGroup(doc, "PE rehearsal stage B");
    statuses["group_start"] = group.Start().ToString();
    using (var tx = new Transaction(doc, "PE rehearsal stage B inner")) {
        statuses["transaction_start"] = tx.Start().ToString();
        Time("mutate_ms", Mutate);
        Time("commit_ms", () => statuses["transaction_commit"] = tx.Commit().ToString());
    }
    after = Snap();
    Time("rollback_ms", () => statuses["group_rollback"] = group.RollBack().ToString());
} else {
    using var tx = new Transaction(doc, "PE rehearsal stage C (real build)");
    statuses["transaction_start"] = tx.Start().ToString();
    Time("mutate_ms", Mutate);
    Time("commit_ms", () => statuses["transaction_commit"] = tx.Commit().ToString());
    after = Snap();
}
times["actual_work_ms"] = work.Elapsed.TotalMilliseconds;
var restored = Snap();
Result(new Dictionary<string, object> {
    ["rehearse"] = "ex1", ["stage"] = Stage, ["system_before"] = before["system"], ["end_before"] = before["end"],
    ["ex_system"] = after["system"], ["end_after"] = after["end"], ["restored_system"] = restored["system"], ["restored_end"] = restored["end"],
    ["modified_before"] = modifiedBefore, ["is_modified_after"] = doc.IsModified, ["transaction_statuses"] = statuses,
    ["times"] = times, ["private_bytes_before"] = bytesBefore, ["private_bytes_after"] = PrivateBytes(), ["exceptions_captured"] = errors
});
'''


def script_body(root: Path, name: str, script: str) -> Path:
    path = root / "scripts" / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    (root / "scripts" / f"{name}.cs").write_text(script, encoding="utf8")
    path.write_text(json.dumps({"scriptContent": script}), encoding="utf8")
    return path


def accept_sdk(root: Path, accept_run: str, name: str, sdk_args: list[str]) -> dict:
    """One SDK verb through acceptance's guarded dispatch (its receipt lands in .artifacts/accept/<run>/ev/<name>.json)."""
    return record(root, [sys.executable, str(HERE / "acceptance.py"), "sdk", accept_run, name, *sdk_args], timeout=1800)


def accept_spans(accept_run: str) -> tuple[list[dict], dict, list[dict]]:
    ev = CHECKOUT / ".artifacts" / "accept" / accept_run / "ev"
    rows = [json.loads(line) for line in (ev / "commands.jsonl").read_text(encoding="utf8").splitlines() if line.strip()] \
        if (ev / "commands.jsonl").exists() else []
    state = json.loads((ev.parent / "run.json").read_text(encoding="utf8")) if (ev.parent / "run.json").exists() else {}
    opens = sorted(ev.glob("doc-open-*.json"))
    return rows, state, [json.loads(o.read_text(encoding="utf8")) for o in opens]


def has_seq(argv: list[str], *words: str) -> bool:
    return any(argv[i:i + len(words)] == list(words) for i in range(len(argv)))


def acceptance_teardown(root: Path, accept_run: str) -> dict:
    record(root, [sys.executable, str(HERE / "acceptance.py"), "teardown", accept_run], timeout=1800)
    receipt = CHECKOUT / ".artifacts" / "accept" / accept_run / "ev" / "teardown.json"
    body = json.loads(receipt.read_text(encoding="utf8")) if receipt.exists() else {}
    surviving = sorted(body.get("livePids") or [])
    clean = bool(body) and not surviving and not body.get("listeners") and not body.get("residue") \
        and not body.get("hostAlive") and not body.get("privateHomeExists")
    return {"clean": clean, "surviving_pids": surviving, "acceptance": body}


def ex1(args: list[str]) -> int:
    run_id = option(args, "--run") or sys.exit("ex1 needs --run <id>")
    if os.name != "nt":
        return needs(["python", "tools/rehearse_probe.py", "ex1", *args])
    root = out_dir(args, run_id)
    model = chadds(args)
    run = {"run": run_id, "verb": "ex1", "commit": commit(), "dispatched_utc": utc(), "arms": ["1b-ex1"], "accept_run": run_id}
    write(root, "run.json", run)
    owner, connector = EX1_END.split(":")
    arm: dict[str, Any] = {"arm": "1b-ex1", "status": "error", "error": "did not finish", "swallowed_exceptions": 0,
                           "try_swallow_detected": False, "end": EX1_END, "expected_system": EX1_SYSTEM, "stages": {}}
    teardown: dict = {"clean": False, "surviving_pids": ["teardown never ran"]}
    try:
        setup = record(root, [sys.executable, str(HERE / "acceptance.py"), "setup", run_id, "--year", "2025", "--all-addins",
                              *[x for s in STAGES for x in ("--model", f"{model}={s}.rvt")]], timeout=3600)
        if setup["exitCode"] != 0:
            raise RuntimeError(f"acceptance setup exited {setup['exitCode']} (see {setup['log']})")
        rows, state, opens = accept_spans(run_id)
        copies = {Path(m["copy"]).stem: m for m in state.get("modelCopies") or []}
        bytes_before = None
        for i, stage in enumerate(STAGES):
            open_id = dig(opens[i], "result.document.openId") or dig(opens[i], "result.openId") or dig(opens[i], "docId")
            body = script_body(root, f"ex1-{stage}", EX1_SCRIPT.replace("__STAGE__", stage).replace("__OWNER__", owner)
                               .replace("__CONNECTOR__", connector))
            call = accept_sdk(root, run_id, f"rehearse-ex1-{stage}",
                              ["ops", "invoke", "--launch", f"acc-{run_id}", "--product-id", "pe.tools",
                               "--op", "scripting.execute", "--input-json", f"@{body}", "--timeout-ms", "900000", "--json"])
            receipt = CHECKOUT / ".artifacts" / "accept" / run_id / "ev" / f"rehearse-ex1-{stage}.json"
            raw = receipt.read_text(encoding="utf8") if receipt.exists() else call["stdout"]
            result = find_marked(last_json(raw) or raw)
            if result is None:
                raise RuntimeError(f"stage {stage}: no script result in the envelope (exit {call['exitCode']}, see {call['log']})")
            sha = (copies.get(stage) or {}).get("copySha256")
            system_before, ex_system = result["system_before"], result["ex_system"]
            restored = stage == "C" or (json.dumps(result["restored_system"], sort_keys=True) == json.dumps(system_before, sort_keys=True)
                                        and json.dumps(result["restored_end"], sort_keys=True) == json.dumps(result["end_before"], sort_keys=True)
                                        and result["is_modified_after"] is False)
            arm["stages"][stage] = {
                **{k: v for k, v in result.items() if k not in ("rehearse", "times")},
                "timings": result["times"], "stage_wall_ms": span(call), "model_sha256": sha,
                "restored_clean": None if stage == "C" else restored,
                "harm": harm_of(system_before, ex_system) if isinstance(ex_system, dict) and not is_exception(ex_system) else
                {"fired": None, "reason": "system unreadable at this stage"},
                "counters": (ex_system or {}).get("counters") if isinstance(ex_system, dict) else None,
            }
            bytes_before = bytes_before or result.get("private_bytes_before")
        rows, _, _ = accept_spans(run_id)
        stamps = [r for r in rows if not has_seq(r.get("argv") or [], "--plan")]
        start = next((r for r in stamps if has_seq(r.get("argv") or [], "session", "start")), {})
        opens_ms = [ms_between(r.get("start"), r.get("end")) for r in stamps if has_seq(r.get("argv") or [], "docs", "open")]
        stage_times = [arm["stages"][s]["timings"] for s in STAGES]
        arm["timings"] = {
            "dispatch_ms": ms_between(run["dispatched_utc"], setup["start"]),
            "startup_ms": ms_between(start.get("start"), start.get("end")),
            "model_open_ms": sum(opens_ms) if opens_ms and all(finite(v) for v in opens_ms) else None,
            "actual_work_ms": sum(t.get("actual_work_ms", 0) for t in stage_times),
            "regenerate_ms": sum(t.get("regenerate_ms", 0) for t in stage_times),
            "commit_ms": sum(t.get("commit_ms", 0) for t in stage_times),
            "rollback_ms": sum(t.get("rollback_ms", 0) for t in stage_times),
            "setup_wall_ms": span(setup),
        }
        arm["memory"] = {"private_bytes_before": bytes_before,
                         "private_bytes_after": arm["stages"]["C"].get("private_bytes_after"),
                         "private_bytes_peak": max(arm["stages"][s].get("private_bytes_after") or 0 for s in STAGES)}
        arm["counters"] = arm["stages"]["C"]["counters"]
        arm["harm_by_stage"] = {s: arm["stages"][s]["harm"].get("fired") for s in STAGES}
        arm["restored_clean"] = all(arm["stages"][s]["restored_clean"] for s in ("A", "B"))
        arm["exceptions_captured"] = [e for s in STAGES for e in arm["stages"][s].get("exceptions_captured") or []]
        arm["status"], arm["error"] = "measured", None
    except Exception as error:  # recorded as the arm's error; the checker rejects it, the process still tears down
        arm["status"], arm["error"] = "error", f"{type(error).__name__}: {error}"
    finally:
        teardown = acceptance_teardown(root, run_id)
        write(root, "teardown.json", teardown)
        write(root, "arm-1b-ex1.json", arm)
    run["exit_code"] = 0 if arm["status"] == "measured" else 1
    return finish(root, run)


# ── worker: Arm 5 ─────────────────────────────────────────────────────────────────────────────────────

OPTION_SCRIPT = r'''
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Threading;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

// J1 Arm 5 · design option __OPTION__ (tools/rehearse_probe.py worker): a 10 ft run of __SIZE__ in duct off the
// EX 1 open end, read, then the group rolls back. __HOLD__ ms of extra regeneration makes the cancellation probe.
const int Option = __OPTION__;
const double SizeIn = __SIZE__;
const int HoldMs = __HOLD__;
const long Owner = __OWNER__;
const int ConnectorId = __CONNECTOR__;
var errors = new List<Dictionary<string, object>>();
object Read(string field, Func<object> read) {
    try { return read(); }
    catch (Exception ex) {
        errors.Add(new Dictionary<string, object> { ["field"] = field, ["type"] = ex.GetType().FullName, ["message"] = ex.Message });
        return new Dictionary<string, object> { ["exception"] = ex.GetType().FullName + ": " + ex.Message };
    }
}
var end = ((MEPCurve)doc.GetElement(new ElementId(Owner))).ConnectorManager.Connectors.Cast<Connector>().First(c => c.Id == ConnectorId);
var system = end.MEPSystem as MechanicalSystem;
var links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()
    .Select(l => l.Name + "|" + (l.GetLinkDocument() != null)).OrderBy(x => x).ToList();
var elementsBefore = new FilteredElementCollector(doc).WhereElementIsNotElementType().GetElementCount();
var w = Stopwatch.StartNew();
object flow = null, connected = null;
if (Option > 0) {
    using var group = new TransactionGroup(doc, "PE rehearsal option " + Option);
    group.Start();
    using (var tx = new Transaction(doc, "PE rehearsal option " + Option)) {
        tx.Start();
        var type = ((Duct)end.Owner).GetTypeId();
        var duct = Duct.Create(doc, type, ((Duct)end.Owner).ReferenceLevel.Id, end, end.Origin + end.CoordinateSystem.BasisZ * 10);
        duct.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM)?.Set(SizeIn / 12);
        var until = Stopwatch.StartNew();
        do { doc.Regenerate(); } while (until.ElapsedMilliseconds < HoldMs);
        tx.Commit();
    }
    flow = Read("flow", () => system == null ? null : (object)Math.Round(UnitUtils.ConvertFromInternalUnits(system.GetFlow(), UnitTypeId.CubicFeetPerMinute), 1));
    connected = Read("is_well_connected", () => system?.IsWellConnected);
    group.RollBack();
}
using var self = Process.GetCurrentProcess();
self.Refresh();
Result(new Dictionary<string, object> {
    ["rehearse"] = "option", ["option"] = Option, ["work_ms"] = w.Elapsed.TotalMilliseconds, ["flow_cfm"] = flow,
    ["is_well_connected"] = connected, ["links"] = links, ["is_modified"] = doc.IsModified,
    ["elements_before"] = elementsBefore, ["elements_after"] = new FilteredElementCollector(doc).WhereElementIsNotElementType().GetElementCount(),
    ["private_bytes"] = self.PrivateMemorySize64, ["pid"] = self.Id, ["exceptions_captured"] = errors
});
'''


def option_script(n: int, size: float, hold_ms: int = 0) -> str:
    owner, connector = EX1_END.split(":")
    return (OPTION_SCRIPT.replace("__OPTION__", str(n)).replace("__SIZE__", str(size)).replace("__HOLD__", str(hold_ms))
            .replace("__OWNER__", owner).replace("__CONNECTOR__", connector))


def pe_revit(root: Path, args: list[str], timeout: int = 1800) -> dict:
    return record(root, ["dotnet", "tool", "run", "pe-revit", "--", *args], timeout=timeout)


def worker(args: list[str]) -> int:
    run_id = option(args, "--run") or sys.exit("worker needs --run <id>")
    worker_id = option(args, "--worker-id") or sys.exit("worker needs --worker-id <id>")
    if os.name != "nt":
        return needs(["python", "tools/rehearse_probe.py", "worker", *args])
    root = out_dir(args, run_id)
    model = chadds(args)
    run = {"run": run_id, "verb": "worker", "commit": commit(), "dispatched_utc": utc(), "arms": ["5-worker"], "accept_run": run_id}
    write(root, "run.json", run)
    arm: dict[str, Any] = {"arm": "5-worker", "status": "error", "error": "did not finish", "swallowed_exceptions": 0,
                           "try_swallow_detected": False, "worker_id": worker_id, "options": [], "in_place": []}
    timings: dict[str, Any] = {}
    revit_before = revit_pids()
    worker_pid: int | None = None
    started_worker = False
    try:
        setup = record(root, [sys.executable, str(HERE / "acceptance.py"), "setup", run_id, "--year", "2025", "--all-addins",
                              "--model", f"{model}=A.rvt"], timeout=3600)
        if setup["exitCode"] != 0:
            raise RuntimeError(f"acceptance setup exited {setup['exitCode']} (see {setup['log']})")
        rows, state, opens = accept_spans(run_id)
        timings["dispatch_ms"] = ms_between(run["dispatched_utc"], setup["start"])
        in_place_open = dig(opens[0], "result.document.openId") or dig(opens[0], "result.openId")
        w_copy = root / "docs" / "W.rvt"
        w_copy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(model, w_copy)
        arm["models"] = {"in_place_sha256": (state.get("modelCopies") or [{}])[0].get("copySha256"),
                         "worker_sha256": sha256(w_copy), "source": str(model)}
        main_pids = revit_pids() - revit_before
        start = pe_revit(root, ["session", "start", "--snapshot", "--year", "2025", "--launch-id", worker_id,
                                "--project", "dotnet/Pe.App/Pe.App.csproj", "--background", "--all-addins", "--json"], 3600)
        started_worker = start["exitCode"] == 0
        timings["startup_ms"] = span(start)
        if not started_worker:
            raise RuntimeError(f"worker start exited {start['exitCode']} (see {start['log']})")
        worker_pid = dig(last_json(start["stdout"]) or {}, "session.process.pid") or next(iter(revit_pids() - revit_before - main_pids), None)
        opened = pe_revit(root, ["docs", "open", "--launch", worker_id, "--path", str(w_copy), "--links", "allow", "--json"], 3600)
        timings["model_open_ms"] = span(opened)
        opened_json = last_json(opened["stdout"]) or {}
        worker_open = dig(opened_json, "result.document.openId") or dig(opened_json, "result.openId") or dig(opened_json, "docId")
        if opened["exitCode"] != 0 or not worker_open:
            raise RuntimeError(f"worker docs open exited {opened['exitCode']} (see {opened['log']})")

        def on_worker(name: str, script: str, extra: list[str] | None = None) -> tuple[dict, dict | None]:
            body = script_body(root, name, script)
            call = pe_revit(root, ["ops", "invoke", "--launch", worker_id, "--product-id", "pe.tools",
                                   "--op", "scripting.execute", "--input-json", f"@{body}", "--timeout-ms", "900000",
                                   "--json", *(extra or [])])
            return call, find_marked(last_json(call["stdout"]) or call["stdout"])

        def in_place(name: str, script: str) -> tuple[dict, dict | None]:
            body = script_body(root, name, script)
            call = accept_sdk(root, run_id, name,
                              ["ops", "invoke", "--launch", f"acc-{run_id}", "--product-id", "pe.tools",
                               "--op", "scripting.execute", "--input-json", f"@{body}", "--timeout-ms", "900000", "--json"])
            receipt = CHECKOUT / ".artifacts" / "accept" / run_id / "ev" / f"{name}.json"
            raw = receipt.read_text(encoding="utf8") if receipt.exists() else call["stdout"]
            return call, find_marked(last_json(raw) or raw)

        work = 0.0
        for n, size in ((1, 8), (2, 10), (3, 12)):
            call, result = on_worker(f"worker-option-{n}", option_script(n, size))
            if result is None:
                raise RuntimeError(f"worker option {n}: no script result (exit {call['exitCode']}, see {call['log']})")
            timings[f"option_{n}_ms"] = span(call)
            work += result["work_ms"]
            arm["options"].append({**result, "wall_ms": span(call)})
            call, result = in_place(f"inplace-option-{n}", option_script(n, size))
            if result is None:
                raise RuntimeError(f"in-place option {n}: no script result (exit {call['exitCode']}, see {call['log']})")
            timings[f"inplace_option_{n}_ms"] = span(call)
            arm["in_place"].append({**result, "wall_ms": span(call)})
        timings["actual_work_ms"] = work
        arm["link_parity"] = {"worker": arm["options"][0].get("links"), "in_place": arm["in_place"][0].get("links"),
                              "match": arm["options"][0].get("links") == arm["in_place"][0].get("links")}
        arm["option_parity"] = [{"option": w.get("option"), "match": (w.get("flow_cfm"), w.get("is_well_connected")) ==
                                 (i.get("flow_cfm"), i.get("is_well_connected"))} for w, i in zip(arm["options"], arm["in_place"])]

        body = script_body(root, "worker-cancel", option_script(4, 14, hold_ms=60_000))
        queued = pe_revit(root, ["ops", "invoke", "--launch", worker_id, "--product-id", "pe.tools",
                                 "--op", "scripting.execute", "--input-json", f"@{body}", "--no-wait", "--json"])
        request_id = dig(last_json(queued["stdout"]) or {}, "requestId") or (re.search(r"[0-9a-f]{8}-[0-9a-f-]{27}", queued["stdout"]) or [None])[0]
        cancel = pe_revit(root, ["ops", "cancel", "--product-id", "pe.tools", "--request-id", str(request_id), "--json"])
        waited = pe_revit(root, ["ops", "wait", "--product-id", "pe.tools", "--request-id", str(request_id), "--timeout-sec", "300", "--json"], 900)
        timings["cancel_ms"] = ms_between(cancel["start"], waited["end"])
        _, after = on_worker("worker-after-cancel", option_script(0, 0))
        base = arm["options"][0]
        arm["cancellation"] = {"checked": True, "request_id": request_id, "cancel_exit": cancel["exitCode"], "wait_exit": waited["exitCode"],
                               "cancel_receipt": (last_json(waited["stdout"]) or {}),
                               "clean": bool(after) and after.get("is_modified") == base.get("is_modified")
                               and after.get("elements_after") == base.get("elements_before"),
                               "after": after}
        arm["memory"] = {"private_bytes_before": base.get("private_bytes"), "private_bytes_after": (after or {}).get("private_bytes"),
                         "in_place_private_bytes": arm["in_place"][-1].get("private_bytes")}
        arm["counters"] = {"options": len(arm["options"]), "elements": base.get("elements_before")}
        arm["status"], arm["error"] = "measured", None
    except Exception as error:
        arm["status"], arm["error"] = "error", f"{type(error).__name__}: {error}"
    finally:
        stopped = None
        if started_worker:
            stopped = pe_revit(root, ["session", "stop", "--launch", worker_id, "--unsaved", "discard", "--force", "--json"], 900)
            timings["shutdown_ms"] = span(stopped)
        alive = revit_pids()
        worker_left = sorted({worker_pid} & alive) if worker_pid else []
        arm.setdefault("memory", {})["post_shutdown_private_bytes"] = private_bytes(alive)
        arm["memory"]["post_shutdown_revit_pids"] = sorted(alive)
        arm["worker_teardown"] = {"stopped": bool(stopped) and stopped["exitCode"] == 0 and not worker_left,
                                  "worker_pid": worker_pid, "surviving_pids": worker_left,
                                  "stop_exit": stopped["exitCode"] if stopped else None}
        teardown = acceptance_teardown(root, run_id)
        teardown["surviving_pids"] = sorted(set(teardown["surviving_pids"]) | set(worker_left))
        teardown["clean"] = teardown["clean"] and not worker_left
        arm["timings"] = timings
        write(root, "teardown.json", teardown)
        write(root, "arm-5-worker.json", arm)
    run["exit_code"] = 0 if arm["status"] == "measured" else 1
    return finish(root, run)


def sha256(path: Path) -> str:
    import hashlib  # noqa: PLC0415
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


# ── plan ──────────────────────────────────────────────────────────────────────────────────────────────


def plan() -> int:
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%m%dT%H%M")
    print(f"""# J1 rehearsal probe · Windows driver plan (run from the root of the verification clone)
# PowerShell 7.3+, clean tree at the commit under test, no other Revit running, R25 installed. One drive at a time.
# Every verb below tears down in `finally` and ends by running `check`; its exit code is the verdict, not the drive's.
# Chadds model: the main checkout's .artifacts/revit/detached copy ({CHADDS}); pass --model to override.
git fetch; git checkout --detach <SHA>; mise run setup

# 1. Arms 1A, 1B-synthetic, 2, 3, 4: one frozen build, one bundled pe-revit test (temp copies only; NUnit finally
#    blocks close and delete them; pe-revit test stops its ephemeral Revit). Wraps:
#    dotnet tool run pe-revit -- test --project {TEST_PROJECT} --year 2025 --match '{TEST_MATCH}' --timeout-sec 10800 --json
python tools/rehearse_probe.py nunit --run lp-j1-nunit-{stamp}

# 2. Arm 1B · Chadds EX 1 ({EX1_END}, system {EX1_SYSTEM}) on byte-identical A.rvt/B.rvt/C.rvt. Wraps, with teardown in finally:
#    python tools/acceptance.py setup lp-j1-ex1-{stamp} --year 2025 --all-addins --model <chadds>=A.rvt --model <chadds>=B.rvt --model <chadds>=C.rvt
#    python tools/acceptance.py sdk lp-j1-ex1-{stamp} rehearse-ex1-<A|B|C> ops invoke --launch acc-lp-j1-ex1-{stamp} --product-id pe.tools --op scripting.execute --input-json @<stage>.json
#    python tools/acceptance.py teardown lp-j1-ex1-{stamp}
python tools/rehearse_probe.py ex1 --run lp-j1-ex1-{stamp}

# 3. Arm 5 · warm detached worker vs in place: 3 options on each, a cancelled 60 s option, post-shutdown RAM. Wraps:
#    python tools/acceptance.py setup lp-j1-worker-{stamp} --year 2025 --all-addins --model <chadds>=A.rvt
#    dotnet tool run pe-revit -- session start --snapshot --year 2025 --launch-id lp-j1-aux --project dotnet/Pe.App/Pe.App.csproj --background --all-addins
#    dotnet tool run pe-revit -- docs open --launch lp-j1-aux --path <run>/docs/W.rvt --links allow
#    dotnet tool run pe-revit -- ops invoke --launch lp-j1-aux --product-id pe.tools --op scripting.execute --input-json @<option>.json   (x3, + --no-wait/ops cancel)
#    finally: dotnet tool run pe-revit -- session stop --launch lp-j1-aux --unsaved discard --force ; python tools/acceptance.py teardown lp-j1-worker-{stamp}
python tools/rehearse_probe.py worker --run lp-j1-worker-{stamp} --worker-id lp-j1-aux

# Re-judge any saved run (never trust exit 0): artifacts in .artifacts/rehearse/<run>/
python tools/rehearse_probe.py check .artifacts/rehearse/<run>
""")
    return 0


def main(argv: list[str]) -> int:
    if not argv:
        sys.exit(__doc__)
    if argv[0] in ("--plan", "plan"):
        return plan()
    verb, rest = argv[0], argv[1:]
    if verb == "check":
        if not rest or not Path(rest[0]).is_dir():
            sys.exit(f"No artifact folder {rest[0] if rest else '<missing>'}")
        root = Path(rest[0])
        verdict = check(root)
        write(root, "verdict.json", verdict)
        print(json.dumps(verdict, indent=1))
        return 0 if verdict["verdict"] == "PASS" else 1
    if verb == "nunit":
        return nunit(rest)
    if verb == "ex1":
        return ex1(rest)
    if verb == "worker":
        return worker(rest)
    sys.exit(__doc__)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
