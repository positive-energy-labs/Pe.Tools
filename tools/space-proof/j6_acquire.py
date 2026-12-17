"""J6 · Protect designing — single-job measurement runner for windows-desk (Chadds R25 dense IFC).

Measures primary incremental Space acquisition slicing against unbounded single-shot acquisition
on the primary Revit session, with strict native counter validation, real foreground probe latency
checks, apples-to-apples cold-vs-cold and warm-vs-warm comparisons, and an honest gate verdict.

Usage:
    python tools/space-proof/j6_acquire.py --plan [--model PATH] [--system "SA 7"] [--out PATH]
    python tools/space-proof/j6_acquire.py --selftest
    python tools/space-proof/j6_acquire.py --run [--model PATH] [--system "SA 7"] [--max-focus 40]
        [--context-padding-ft 5] [--slice-ms 500] [--slice-elements 800] [--baseline-repeats 3] [--out PATH]

Scope calibration (Chadds R25 receipts): all 501 `SA 7` focus elements at 15 ft reach admitted 56,129 context
candidates and hit the 1.5M-triangle output budget even single-shot (j6-acq-eaccb3be4). The first 60 `SA 7` ids at
5 ft admitted 16,063 candidates and held the API 25.6 s single-shot (j6-acq-3cd408229). The default scope is the
first 40 `SA 7` ids (fixture order) at 5 ft, the minimum detailed reach `Scene.Write` enforces: still thousands of
Chadds + Global IFC candidates for a shorter run (expected, not yet measured: ~14-18 s single-shot hold).

Completion: a scenario completes when every candidate is acquired (`deferredCandidates == 0`, no `limitReason`).
`completeness.complete` can stay false for model-level omissions such as Chadds' 3 unloaded Revit links; it is
recorded raw, never treated as a budget cutoff.

Runs setup, preflight (SDK bootstrap, TCP exclusions 55000-55048, Global IFC loaded),
all 5 primary scenarios, receipt preservation, and teardown in ONE remote `fleet run` job.
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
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
DEFAULT_MAX_FOCUS = 40
DEFAULT_CONTEXT_PADDING_FT = 5.0
DEFAULT_SLICE_MS = 500.0
DEFAULT_SLICE_ELEMENTS = 800
MAX_TRIANGLES = 1_500_000
TCP_EXCLUSION_BAND = (55000, 55048)

SCENARIOS = (
    "cold-incremental",
    "warm-incremental",
    "warm-single-shot",
    "post-edit-incremental",
    "cold-single-shot",
)

MEASURED_COUNTERS = (
    "completeness.complete",
    "completeness.limitReason",
    "completeness.deferredCandidates",
    "work.longestApiHoldMilliseconds",
    "work.cumulativeApiHoldMilliseconds",
    "work.sliceCount",
    "work.basisValidations",
    "work.ledgerTouches",
    "work.sessionHits",
    "work.nativeGeometryCalls",
    "work.memory",
    "foregroundProbe.latencyMs",
)


class InvalidSampleError(ValueError):
    """Raised when a native Space response or subprocess call fails strict honesty checks."""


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


def select_focus_ids(system_ids: list[int], max_focus: int) -> list[int]:
    """Deterministic focus subset: the first `max_focus` ids in fixture order; 0 keeps the whole system."""
    if isinstance(max_focus, bool) or not isinstance(max_focus, int) or max_focus < 0:
        raise ValueError(f"max_focus must be a non-negative integer, got {max_focus!r}.")
    return list(system_ids[:max_focus]) if max_focus > 0 else list(system_ids)


def scene_scope(focus_ids: list[int], context_padding_ft: float, max_triangles: int) -> dict[str, Any]:
    """The exact scene question a scenario asked; the gate compares scenarios only on an identical scope."""
    return {
        "focusElementCount": len(focus_ids),
        "focusElementIdsSha256": hashlib.sha256(",".join(str(i) for i in focus_ids).encode("ascii")).hexdigest(),
        "contextPaddingFt": float(context_padding_ft),
        "maxTriangles": int(max_triangles),
    }


# ── Pure validation, loop accounting & gate verdict (exercised on Linux via --selftest) ────────


def _require_nonneg_number(obj: dict[str, Any], field: str) -> float:
    val = obj.get(field)
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or val < 0:
        raise InvalidSampleError(f"work.{field} missing or invalid: {val!r}")
    return float(val)


def _require_int(obj: dict[str, Any], field: str, minimum: int = 0) -> int:
    val = obj.get(field)
    if isinstance(val, bool) or not isinstance(val, int) or val < minimum:
        raise InvalidSampleError(f"work.{field} missing or invalid (expected int >= {minimum}): {val!r}")
    return val


def extract_scene_response(payload: Any) -> dict[str, Any]:
    """Unpack a `CapabilityActOutcome` emitted by `pea host call --key revit.detail.space-scene`."""
    if not isinstance(payload, dict):
        raise InvalidSampleError(f"Expected JSON object from pea host call, got {type(payload).__name__}.")
    kind = payload.get("kind")
    if kind == "refused":
        raise InvalidSampleError(
            f"Host refused revit.detail.space-scene ({payload.get('code')}): {payload.get('reason')}"
        )
    if kind != "executed":
        raise InvalidSampleError(f"Unexpected CapabilityActOutcome kind: {kind!r}")
    result = payload.get("result")
    if not isinstance(result, dict) or result.get("kind") != "immediate":
        raise InvalidSampleError(f"Expected immediate CapabilityActOutcome result, got: {result!r}")
    data = result.get("data")
    if not isinstance(data, dict):
        raise InvalidSampleError("Missing result.data object in CapabilityActOutcome.")
    scene = data.get("scene")
    if not isinstance(scene, dict):
        raise InvalidSampleError("Missing result.data.scene receipt in CapabilityActOutcome.")
    return scene


def validate_slice_sample(
    exit_code: int, payload: Any, stderr: str = "", wall_ms: float = 0.0
) -> dict[str, Any]:
    """Strictly validate one `revit.detail.space-scene` response. Never substitutes wall time."""
    if exit_code != 0:
        raise InvalidSampleError(f"Non-zero subprocess exit code {exit_code}: {stderr[-400:]}")

    scene = extract_scene_response(payload)
    work = scene.get("work")
    if not isinstance(work, dict) or not work:
        raise InvalidSampleError("Missing or empty native work counters (work={}).")

    comp = scene.get("completeness")
    if not isinstance(comp, dict) or not comp:
        raise InvalidSampleError("Missing or empty completeness object.")

    complete = comp.get("complete")
    if not isinstance(complete, bool):
        raise InvalidSampleError(f"completeness.complete must be boolean, got {complete!r}.")

    limit_reason = comp.get("limitReason")
    if limit_reason is not None and (not isinstance(limit_reason, str) or not limit_reason):
        raise InvalidSampleError(f"completeness.limitReason must be null or a non-empty string, got {limit_reason!r}.")

    deferred = comp.get("deferredCandidates")
    if deferred is not None and (isinstance(deferred, bool) or not isinstance(deferred, int) or deferred < 0):
        raise InvalidSampleError(f"completeness.deferredCandidates invalid: {deferred!r}")

    # `complete` also folds in model-level omissions (Chadds R25 j6-acq-3cd408229: 3 unloaded Revit links keep it
    # false with deferredCandidates 0 and no limitReason). Only an acquisition cutoff must name its limitReason.
    if limit_reason is None and deferred is not None and deferred > 0:
        raise InvalidSampleError(
            f"deferredCandidates={deferred} without a limitReason: deferred work must name its limit (Astra B6)."
        )
    if limit_reason is None and deferred is None and not complete:
        raise InvalidSampleError(
            "Incomplete slice with unknown deferredCandidates must declare a non-empty limitReason, got None."
        )
    acquisition_complete = deferred == 0 and limit_reason is None

    longest_hold = _require_nonneg_number(work, "longestApiHoldMilliseconds")
    cumulative_hold = _require_nonneg_number(work, "cumulativeApiHoldMilliseconds")
    if cumulative_hold + 1e-6 < longest_hold:
        raise InvalidSampleError(
            f"work.cumulativeApiHoldMilliseconds ({cumulative_hold}) < longestApiHoldMilliseconds ({longest_hold})."
        )
    slice_count = _require_int(work, "sliceCount", minimum=1)
    basis_validations = _require_int(work, "basisValidations", minimum=0)
    ledger_touches = _require_int(work, "ledgerTouches", minimum=0)
    session_hits = _require_int(work, "sessionHits", minimum=0)
    native_geometry_calls = _require_int(work, "nativeGeometryCalls", minimum=0)

    elements_count = scene.get("elements")
    if isinstance(elements_count, list):
        elements_count = len(elements_count)
    elif elements_count is not None and (isinstance(elements_count, bool) or not isinstance(elements_count, int)):
        elements_count = None

    return {
        "exitCode": exit_code,
        "wallMs": round(float(wall_ms), 2),
        "acquisitionComplete": acquisition_complete,
        "complete": complete,
        "completenessClass": comp.get("class"),
        "limitReason": limit_reason,
        "deferredCandidates": deferred,
        "elements": elements_count,
        "triangles": scene.get("triangles"),
        "work": {
            "longestApiHoldMilliseconds": longest_hold,
            "cumulativeApiHoldMilliseconds": cumulative_hold,
            "sliceCount": slice_count,
            "basisValidations": basis_validations,
            "ledgerTouches": ledger_touches,
            "sessionHits": session_hits,
            "nativeGeometryCalls": native_geometry_calls,
            "nativeMilliseconds": work.get("nativeMilliseconds"),
            "memory": work.get("memory"),
            "phaseMilliseconds": work.get("phaseMilliseconds"),
        },
    }


def run_scene_sequence(
    call_fn: Callable[[int], tuple[int, Any, str, float]],
    *,
    max_slices: int = 200,
    require_single_shot: bool = False,
) -> dict[str, Any]:
    """Drive bounded or single-shot `revit.detail.space-scene` calls with strict progress checks."""
    t0 = time.monotonic()
    slices: list[dict[str, Any]] = []
    longest_hold = 0.0
    cumulative_hold = 0.0
    prev_deferred: int | None = None
    prev_elements: int | None = None
    error: str | None = None
    acquisition_complete = False

    for step in range(1, max_slices + 1):
        code, payload, stderr, wall_ms = call_fn(step)
        try:
            validated = validate_slice_sample(code, payload, stderr=stderr, wall_ms=wall_ms)
        except InvalidSampleError as exc:
            slices.append(
                {
                    "slice": step,
                    "exitCode": code,
                    "wallMs": round(float(wall_ms), 2),
                    "error": str(exc),
                    **({"stderrTail": stderr[-400:]} if stderr else {}),
                }
            )
            error = f"Slice {step} invalid: {exc}"
            break

        validated["slice"] = step
        slices.append(validated)
        # A later slice answers for the whole scene so far: fewer elements than before is lost progress, even when final.
        if prev_elements is not None and isinstance(validated["elements"], int) and validated["elements"] < prev_elements:
            error = f"Slice {step} lost prior progress: elements {prev_elements} -> {validated['elements']}."
            break
        work = validated["work"]
        longest_hold = max(longest_hold, work["longestApiHoldMilliseconds"])
        cumulative_hold += work["cumulativeApiHoldMilliseconds"]

        # The loop completes when every loaded candidate is acquired, even if completeness.complete stays false
        # for model-level omissions such as unloaded links (recorded raw per slice and in finalCompleteness).
        if validated["acquisitionComplete"]:
            acquisition_complete = True
            break

        if require_single_shot:
            error = (
                f"Single-shot scene did not complete in 1 call "
                f"(limitReason={validated['limitReason']!r}, deferred={validated['deferredCandidates']!r})."
            )
            break

        reason = validated["limitReason"]
        if reason == "slice-budget-exhausted":
            error = (
                f"Slice {step} hit terminal partial 'slice-budget-exhausted' "
                f"(deferred={validated['deferredCandidates']!r}); no further progress possible under this budget."
            )
            break
        if reason != "slice-budget":
            error = (
                f"Slice {step} stopped with non-resumable limitReason={reason!r} "
                f"(deferred={validated['deferredCandidates']!r})."
            )
            break

        deferred = validated["deferredCandidates"]
        elements = validated["elements"]
        if prev_deferred is not None and deferred is not None and deferred >= prev_deferred:
            error = (
                f"Slice {step} stalled: deferredCandidates did not decrease "
                f"({prev_deferred} -> {deferred})."
            )
            break
        if deferred is None and prev_elements is not None and elements is not None and elements <= prev_elements:
            error = (
                f"Slice {step} stalled: elements did not increase "
                f"({prev_elements} -> {elements})."
            )
            break

        prev_deferred = deferred
        prev_elements = elements
    else:
        error = f"Exceeded max_slices ({max_slices}) without acquiring every candidate (deferredCandidates=0)."

    total_ms = round((time.monotonic() - t0) * 1000.0, 2)
    last_work = slices[-1].get("work") if slices and isinstance(slices[-1].get("work"), dict) else {}
    last = slices[-1] if slices else {}
    status = "ok" if (error is None and acquisition_complete) else "invalid"
    return {
        "status": status,
        "error": error,
        "acquisitionComplete": acquisition_complete,
        "finalCompleteness": {
            "complete": last.get("complete"),
            "class": last.get("completenessClass"),
            "limitReason": last.get("limitReason"),
            "deferredCandidates": last.get("deferredCandidates"),
        },
        "elements": last.get("elements"),
        "triangles": last.get("triangles"),
        "totalMs": total_ms,
        "sliceCount": len(slices),
        "slices": slices,
        "primaryStall": {
            "longestApiHoldMs": round(longest_hold, 2),
            "cumulativeApiHoldMs": round(cumulative_hold, 2),
        },
        "primarySceneMemory": last_work.get("memory"),
        "astraD8": {
            "basisValidations": last_work.get("basisValidations"),
            "ledgerTouches": last_work.get("ledgerTouches"),
            "ledgerMs": (last_work.get("phaseMilliseconds") or {}).get("ledger"),
        },
        "totals": {
            "sessionHits": sum(
                s["work"]["sessionHits"] for s in slices if isinstance(s.get("work"), dict)
            ),
            "nativeGeometryCalls": sum(
                s["work"]["nativeGeometryCalls"] for s in slices if isinstance(s.get("work"), dict)
            ),
        },
    }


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


def _scenario_valid(scenario: dict[str, Any] | None, label: str) -> list[str]:
    problems: list[str] = []
    if not isinstance(scenario, dict):
        return [f"{label}: missing scenario object"]
    if scenario.get("status") != "ok":
        problems.append(f"{label}: status={scenario.get('status')!r} error={scenario.get('error')!r}")
    if scenario.get("acquisitionComplete") is not True:
        problems.append(f"{label}: acquisitionComplete={scenario.get('acquisitionComplete')!r}")
    fg = scenario.get("foregroundProbe") or {}
    fg_failures = fg.get("failures") or []
    if fg_failures:
        problems.append(f"{label}: {len(fg_failures)} foreground probe failure(s)")
    if not scenario.get("slices"):
        problems.append(f"{label}: zero slices recorded")
    return problems


def evaluate_gate(
    cold_single_shot: dict[str, Any],
    cold_incremental: dict[str, Any],
    warm_single_shot_repeats: list[dict[str, Any]],
    warm_incremental_repeats: list[dict[str, Any]],
    post_edit_incremental: dict[str, Any],
) -> dict[str, Any]:
    """Apples-to-apples gate comparing primary incremental slicing vs unbounded single-shot."""
    problems: list[str] = []
    problems.extend(_scenario_valid(cold_single_shot, "cold-single-shot"))
    problems.extend(_scenario_valid(cold_incremental, "cold-incremental"))
    problems.extend(_scenario_valid(post_edit_incremental, "post-edit-incremental"))

    if len(warm_single_shot_repeats) < 2:
        problems.append(f"warm-single-shot: need >= 2 repeats, got {len(warm_single_shot_repeats)}")
    for idx, rep in enumerate(warm_single_shot_repeats):
        problems.extend(_scenario_valid(rep, f"warm-single-shot[{idx}]"))

    if len(warm_incremental_repeats) < 2:
        problems.append(f"warm-incremental: need >= 2 repeats, got {len(warm_incremental_repeats)}")
    for idx, rep in enumerate(warm_incremental_repeats):
        problems.extend(_scenario_valid(rep, f"warm-incremental[{idx}]"))

    # Every scenario must answer the identical scene question (same focus ids, reach and triangle budget).
    if not problems:
        reference = cold_incremental.get("sceneScope")
        if not isinstance(reference, dict) or not reference:
            problems.append("cold-incremental: missing sceneScope")
        else:
            labelled = [("cold-single-shot", cold_single_shot), ("post-edit-incremental", post_edit_incremental)]
            labelled += [(f"warm-single-shot[{i}]", r) for i, r in enumerate(warm_single_shot_repeats)]
            labelled += [(f"warm-incremental[{i}]", r) for i, r in enumerate(warm_incremental_repeats)]
            for label, scenario in labelled:
                if scenario.get("sceneScope") != reference:
                    problems.append(
                        f"{label}: sceneScope {scenario.get('sceneScope')!r} differs from cold-incremental {reference!r}"
                    )

    # Both cold runs must acquire the same final scene, or the hold comparison compares different work.
    if not problems:
        for field in ("elements", "triangles"):
            single, incremental = cold_single_shot.get(field), cold_incremental.get(field)
            if not isinstance(single, int) or isinstance(single, bool) or single != incremental:
                problems.append(
                    f"cold-single-shot {field}={single!r} differs from cold-incremental {field}={incremental!r}"
                )

    # Verify cold runs were genuinely cold (slice 1 had 0 session hits).
    if not problems:
        cold_ss_hits = cold_single_shot["slices"][0]["work"]["sessionHits"]
        cold_inc_hits = cold_incremental["slices"][0]["work"]["sessionHits"]
        if cold_ss_hits != 0:
            problems.append(
                f"cold-single-shot was not cold: slice 1 had sessionHits={cold_ss_hits} (expected 0)"
            )
        if cold_inc_hits != 0:
            problems.append(
                f"cold-incremental was not cold: slice 1 had sessionHits={cold_inc_hits} (expected 0)"
            )

    if problems:
        line = "VERDICT=INVALID: " + "; ".join(problems)
        return {
            "decision": "INVALID",
            "passed": False,
            "problems": problems,
            "verdictLine": line,
        }

    cold_ss_hold = float(cold_single_shot["primaryStall"]["longestApiHoldMs"])
    cold_inc_hold = float(cold_incremental["primaryStall"]["longestApiHoldMs"])
    cold_hold_reduction = round(cold_ss_hold - cold_inc_hold, 2)
    cold_reduces_hold = cold_inc_hold < cold_ss_hold

    cold_ss_fg = (cold_single_shot.get("foregroundProbe") or {}).get("latencyMs") or []
    cold_inc_fg = (cold_incremental.get("foregroundProbe") or {}).get("latencyMs") or []

    warm_ss_hold = summarize_samples([float(r["primaryStall"]["longestApiHoldMs"]) for r in warm_single_shot_repeats])
    warm_inc_hold = summarize_samples([float(r["primaryStall"]["longestApiHoldMs"]) for r in warm_incremental_repeats])
    warm_ss_e2e = summarize_samples([float(r["totalMs"]) for r in warm_single_shot_repeats])
    warm_inc_e2e = summarize_samples([float(r["totalMs"]) for r in warm_incremental_repeats])

    warm_reuses_session = all(
        r["totals"]["sessionHits"] > 0 for r in warm_incremental_repeats
    )
    post_edit_complete = post_edit_incremental["acquisitionComplete"] is True

    passed = cold_reduces_hold and warm_reuses_session and post_edit_complete
    decision = "PASS_INCREMENTAL" if passed else "FAIL_GATE"
    verdict_line = (
        f"VERDICT={decision}: cold longestApiHoldMs incremental={cold_inc_hold:.1f}ms vs "
        f"single-shot={cold_ss_hold:.1f}ms (reduction={cold_hold_reduction:.1f}ms, "
        f"{'PASS' if cold_reduces_hold else 'NO'}), "
        f"warm hold mean inc={warm_inc_hold['mean']:.1f}ms vs ss={warm_ss_hold['mean']:.1f}ms, "
        f"warmSessionReuse={warm_reuses_session}, postEditComplete={post_edit_complete}."
    )
    return {
        "decision": decision,
        "passed": passed,
        "problems": [],
        "cold": {
            "singleShotLongestApiHoldMs": round(cold_ss_hold, 2),
            "incrementalLongestApiHoldMs": round(cold_inc_hold, 2),
            "holdReductionMs": cold_hold_reduction,
            "reducesHold": cold_reduces_hold,
            "incrementalSliceCount": cold_incremental["sliceCount"],
            "singleShotForegroundMaxMs": round(max(cold_ss_fg), 2) if cold_ss_fg else None,
            "incrementalForegroundMaxMs": round(max(cold_inc_fg), 2) if cold_inc_fg else None,
        },
        "warm": {
            "singleShotLongestApiHold": warm_ss_hold,
            "incrementalLongestApiHold": warm_inc_hold,
            "singleShotEndToEnd": warm_ss_e2e,
            "incrementalEndToEnd": warm_inc_e2e,
            "incrementalSessionReuse": warm_reuses_session,
        },
        "postEdit": {
            "complete": post_edit_complete,
            "sliceCount": post_edit_incremental["sliceCount"],
            "longestApiHoldMs": post_edit_incremental["primaryStall"]["longestApiHoldMs"],
        },
        "sceneScope": cold_incremental["sceneScope"],
        "finalScene": {
            "elements": cold_incremental["elements"],
            "triangles": cold_incremental["triangles"],
            "completeness": cold_incremental["finalCompleteness"],
        },
        "verdictLine": verdict_line,
    }


def validate_args(args: argparse.Namespace) -> None:
    if isinstance(args.max_focus, bool) or args.max_focus < 0:
        raise ValueError(f"--max-focus must be >= 0 (0 = every system id), got {args.max_focus!r}.")
    if not math.isfinite(args.context_padding_ft) or not 0 <= args.context_padding_ft <= 1000:
        raise ValueError(f"--context-padding-ft must be between 0 and 1000, got {args.context_padding_ft!r}.")
    if not math.isfinite(args.slice_ms) or args.slice_ms <= 0:
        raise ValueError(f"--slice-ms must be a finite positive number, got {args.slice_ms!r}.")
    if args.slice_elements <= 0:
        raise ValueError(f"--slice-elements must be positive, got {args.slice_elements!r}.")


def build_plan(args: argparse.Namespace) -> dict[str, Any]:
    commit = git("rev-parse", "HEAD") or "unknown"
    model = Path(args.model) if args.model else default_model_path()
    validate_args(args)
    system_ids = load_fixture_ids(args.system)
    focus_ids = select_focus_ids(system_ids, args.max_focus)
    out_path = (
        Path(args.out)
        if args.out
        else CHECKOUT / ".artifacts" / "accept" / "j6-acquire" / f"{commit[:9]}-{utc_stamp()}" / "results.json"
    )
    return {
        "schema": "pe.j6-acquire-plan/4",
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
        "totalSystemFocusCount": len(system_ids),
        "maxFocus": args.max_focus,
        "contextPaddingFt": args.context_padding_ft,
        "maxTriangles": MAX_TRIANGLES,
        "sceneScope": scene_scope(focus_ids, args.context_padding_ft, MAX_TRIANGLES),
        "baselineRepeats": args.baseline_repeats,
        "sliceMaxMilliseconds": args.slice_ms,
        "sliceMaxElements": args.slice_elements,
        "scenarios": list(SCENARIOS),
        "measuredCounters": list(MEASURED_COUNTERS),
        "preflightChecks": [
            "commit-pinned",
            "sdk-bootstrap-2025",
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
            "PASS_INCREMENTAL only if every scenario acquires every candidate (deferredCandidates=0, no limitReason; "
            "completeness.complete may stay false for model-level omissions such as unloaded links) with valid "
            "native counters (zero substituted wall times, zero probe/subprocess failures, zero stalls), "
            "every scenario asks the identical sceneScope (focus ids, contextPaddingFt, maxTriangles), "
            "cold single-shot and cold incremental acquire the same final elements and triangles, "
            "both cold runs start at sessionHits=0, cold incremental reduces native "
            "longestApiHoldMilliseconds vs cold single-shot, warm incremental reuses session "
            "memory, and post-edit incremental completes cleanly."
        ),
    }


# ── Windows-desk preflight & live single-job execution ─────────────────────────────────────────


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


def run_cmd(
    argv: list[str], cwd: Path = CHECKOUT, env: dict[str, str] | None = None, timeout: int = 1800
) -> tuple[int, str, str, float]:
    t0 = time.monotonic()
    proc = subprocess.run(
        argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False
    )
    return proc.returncode, proc.stdout, proc.stderr, round((time.monotonic() - t0) * 1000.0, 2)


def parse_last_json(text: str) -> Any:
    if "{" not in text:
        return None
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


CHECK_IFC_LINK_SCRIPT = f"""
using System;
using System.Linq;
using Autodesk.Revit.DB;

var link = new FilteredElementCollector(doc)
    .OfClass(typeof(RevitLinkInstance))
    .Cast<RevitLinkInstance>()
    .FirstOrDefault(l => l.UniqueId == "{REQUIRED_IFC_PLACEMENT}");
if (link is null) {{
    Result(new {{ linkUniqueId = "{REQUIRED_IFC_PLACEMENT}", found = false, loaded = false }});
}} else {{
    var type = doc.GetElement(link.GetTypeId()) as RevitLinkType;
    var loaded = type is not null && RevitLinkType.IsLoaded(doc, type.Id) && link.GetLinkDocument() is not null;
    Result(new {{
        linkUniqueId = link.UniqueId,
        found = true,
        loaded,
        name = link.Name
    }});
}}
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


def run_script_checked(
    run_id: str, doc_key: str, script_path: Path, env: dict[str, str], label: str
) -> dict[str, Any]:
    code, out, err, ms = run_cmd(
        [
            sys.executable,
            str(CHECKOUT / "tools" / "acceptance.py"),
            "run",
            run_id,
            "--",
            *PEA_ARGV,
            "script",
            "execute",
            "--file",
            str(script_path),
            "--permission-mode",
            "NoTransaction",
            "--document-key",
            doc_key,
            "--json",
        ],
        cwd=PEA_CWD,
        env=env,
        timeout=300,
    )
    parsed = parse_last_json(out)
    if code != 0 or not isinstance(parsed, dict) or parsed.get("status") != "Succeeded":
        raise RuntimeError(
            f"{label} script failed (exit={code}, status={(parsed or {}).get('status') if isinstance(parsed, dict) else None}): "
            f"stdout={out[-800:]} stderr={err[-400:]}"
        )
    data = parsed.get("data")
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except json.JSONDecodeError:
            pass
    return {"elapsedMs": ms, "status": parsed.get("status"), "data": data}


DETACHED_ACTION_RE = re.compile(
    r"\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}):\s*detached:\s*this client stopped waiting"
)


def parse_detached_action_id(stderr: str) -> str | None:
    """Extract the server action UUID when `pea host call` detaches at its 30 s client wait."""
    match = DETACHED_ACTION_RE.search(stderr or "")
    return match.group(1) if match else None


def call_pea_host_with_reattach(
    base_argv: list[str],
    *,
    env: dict[str, str],
    max_wait_s: float = 900.0,
    runner: Callable[[list[str]], tuple[int, str, str, float]] | None = None,
) -> tuple[int, str, str, float]:
    """Run `pea host call` and re-attach with `--action-id` if a long native hold exceeds 30 s."""
    exec_fn = runner or (lambda argv: run_cmd(argv, cwd=PEA_CWD, env=env, timeout=int(max_wait_s)))
    argv = list(base_argv)
    total_ms = 0.0
    t0 = time.monotonic()
    seen_action_id: str | None = None
    while True:
        code, out, err, ms = exec_fn(argv)
        total_ms += ms
        if code == 0:
            return code, out, err, round(total_ms, 2)
        action_id = parse_detached_action_id(err)
        if not action_id or (time.monotonic() - t0) >= max_wait_s:
            return code, out, err, round(total_ms, 2)
        if seen_action_id is None:
            seen_action_id = action_id
            argv = [*base_argv, "--action-id", action_id]


def probe_foreground_loop(
    stop_event: threading.Event,
    run_id: str,
    doc_key: str,
    env: dict[str, str],
    samples: list[float],
    failures: list[dict[str, Any]],
) -> None:
    empty_req = HERE / "empty.json"
    probe_argv = [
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
    ]
    while not stop_event.is_set():
        code, out, err, ms = call_pea_host_with_reattach(
            probe_argv, env=env, max_wait_s=300.0
        )
        payload = parse_last_json(out)
        if code != 0 or not isinstance(payload, dict) or payload.get("kind") != "executed":
            failures.append(
                {
                    "exitCode": code,
                    "wallMs": ms,
                    "kind": payload.get("kind") if isinstance(payload, dict) else None,
                    "stdoutTail": out[-400:],
                    "stderrTail": err[-400:],
                }
            )
        else:
            samples.append(ms)
        stop_event.wait(0.25)


def run_live_scene(
    run_id: str,
    doc_key: str,
    focus_ids: list[int],
    context_padding_ft: float,
    slice_ms: float | None,
    slice_elements: int | None,
    work_dir: Path,
    env: dict[str, str],
    *,
    require_single_shot: bool = False,
    measure_foreground: bool = True,
) -> dict[str, Any]:
    req_body: dict[str, Any] = {
        "elementIds": focus_ids,
        "contextPaddingFt": context_padding_ft,
        "maxTriangles": MAX_TRIANGLES,
        "contextRepresentation": "meshes",
    }
    if slice_ms is not None:
        req_body["sliceMaxMilliseconds"] = slice_ms
    if slice_elements is not None:
        req_body["sliceMaxElements"] = slice_elements
    req_file = work_dir / f"scene-req-{time.monotonic_ns()}.json"
    req_file.write_text(json.dumps(req_body), encoding="utf8")

    fg_samples: list[float] = []
    fg_failures: list[dict[str, Any]] = []
    stop_fg = threading.Event()
    fg_thread = None
    if measure_foreground:
        fg_thread = threading.Thread(
            target=probe_foreground_loop,
            args=(stop_fg, run_id, doc_key, env, fg_samples, fg_failures),
            daemon=True,
        )
        fg_thread.start()

    def invoke_slice(_step: int) -> tuple[int, Any, str, float]:
        code, out, err, wall_ms = call_pea_host_with_reattach(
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
            ],
            env=env,
            max_wait_s=900.0,
        )
        return code, parse_last_json(out), err, wall_ms

    try:
        scenario = run_scene_sequence(
            invoke_slice, max_slices=200, require_single_shot=require_single_shot
        )
    finally:
        stop_fg.set()
        if fg_thread is not None:
            fg_thread.join(timeout=30)

    scenario["sceneScope"] = scene_scope(focus_ids, context_padding_ft, MAX_TRIANGLES)
    scenario["foregroundProbe"] = {
        "latencyMs": fg_samples,
        "failures": fg_failures,
    }
    if fg_failures and scenario["status"] == "ok":
        scenario["status"] = "invalid"
        scenario["error"] = f"Foreground probe had {len(fg_failures)} failure(s)."
    return scenario


def reopen_primary_document(
    run_id: str, session_id: str, open_id: str, doc_path: str, env: dict[str, str]
) -> tuple[str, str]:
    """Close and reopen the disposable copy so SessionAcquisition starts genuinely cold."""
    close_code, close_out, close_err, _ = run_cmd(
        [
            sys.executable,
            str(CHECKOUT / "tools" / "acceptance.py"),
            "run",
            run_id,
            "--",
            "dotnet",
            "tool",
            "run",
            "pe-revit",
            "--",
            "doc",
            "close",
            "--id",
            session_id,
            "--doc",
            open_id,
            "--unsaved",
            "discard",
            "--json",
        ],
        env=env,
        timeout=180,
    )
    if close_code != 0:
        raise RuntimeError(f"pe-revit doc close failed ({close_code}): {close_out[-400:]} {close_err[-400:]}")

    open_code, open_out, open_err, _ = run_cmd(
        [
            sys.executable,
            str(CHECKOUT / "tools" / "acceptance.py"),
            "run",
            run_id,
            "--",
            "dotnet",
            "tool",
            "run",
            "pe-revit",
            "--",
            "doc",
            "open",
            doc_path,
            "--id",
            session_id,
            "--year",
            "2025",
            "--links",
            "allow",
            "--deadline",
            "4m",
            "--json",
        ],
        env=env,
        timeout=300,
    )
    parsed = parse_last_json(open_out) or {}
    doc_info = (parsed.get("result") or {}).get("document") or {}
    new_key = doc_info.get("key")
    new_open_id = doc_info.get("openId")
    if open_code != 0 or not new_key or not new_open_id:
        raise RuntimeError(f"pe-revit doc open failed ({open_code}): {open_out[-400:]} {open_err[-400:]}")
    return str(new_key), str(new_open_id)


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
    env = os.environ.copy()

    results: dict[str, Any] = {
        "schema": "pe.j6-acquire-results/3",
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
            raise RuntimeError(f"SDK bootstrap check failed ({sdk_code}): {sdk_err}")

        # 2. Setup primary controlled session via acceptance.py (Chadds R25, --all-addins).
        setup_code, _setup_out, setup_err, setup_ms = run_cmd(
            plan["setupCommand"], env=env, timeout=900
        )
        results["preflight"]["setupExit"] = setup_code
        results["preflight"]["setupMs"] = setup_ms
        if setup_code != 0:
            results["preflight"]["setupStderrTail"] = setup_err[-1500:]
            raise RuntimeError(f"acceptance setup failed ({setup_code}): {setup_err[-500:]}")

        accept_root = CHECKOUT / ".artifacts" / "accept" / args.run_id
        accept_state = json.loads((accept_root / "run.json").read_text(encoding="utf8"))
        doc_open = json.loads((accept_root / "ev" / "doc-open-0.json").read_text(encoding="utf8"))
        doc_info = doc_open["result"]["document"]
        primary_session_id = str(accept_state["sessions"][0])
        primary_doc_key = str(doc_info["key"])
        primary_open_id = str(doc_info["openId"])
        primary_doc_path = str(doc_info.get("path") or model_path)
        results["preflight"]["primarySessionId"] = primary_session_id
        results["preflight"]["primaryDocumentKey"] = primary_doc_key
        results["preflight"]["primaryOpenId"] = primary_open_id

        # 3. Verify Global IFC placement is loaded (strict exit & status check).
        ifc_script = work_dir / "check-ifc-link.cs"
        ifc_script.write_text(CHECK_IFC_LINK_SCRIPT, encoding="utf8")
        ifc_check = run_script_checked(args.run_id, primary_doc_key, ifc_script, env, "preflight-ifc-link")
        results["preflight"]["globalIfcCheck"] = ifc_check
        ifc_data = ifc_check.get("data") if isinstance(ifc_check.get("data"), dict) else {}
        if ifc_data.get("loaded") is not True:
            raise RuntimeError(
                f"Required Global IFC placement {REQUIRED_IFC_PLACEMENT} is not loaded: {ifc_data}"
            )
        write_receipt(out_path, results)

        focus_ids = select_focus_ids(load_fixture_ids(args.system), args.max_focus)
        padding = args.context_padding_ft

        # 4. Cold incremental (first acquisition on freshly opened doc -> sessionHits must be 0 on slice 1).
        cold_inc = run_live_scene(
            args.run_id, primary_doc_key, focus_ids, padding, args.slice_ms, args.slice_elements, work_dir, env
        )
        results["scenarios"]["cold-incremental"] = cold_inc
        write_receipt(out_path, results)

        # 5. Warm incremental repeats (same limits; quantifies warm baseline noise band).
        warm_inc_runs = [
            run_live_scene(
                args.run_id, primary_doc_key, focus_ids, padding, args.slice_ms, args.slice_elements, work_dir, env
            )
            for _ in range(args.baseline_repeats)
        ]
        results["scenarios"]["warm-incremental"] = {
            "repeats": warm_inc_runs,
            "holdSummary": summarize_samples(
                [r["primaryStall"]["longestApiHoldMs"] for r in warm_inc_runs if r["status"] == "ok"]
            ),
            "endToEndSummary": summarize_samples(
                [r["totalMs"] for r in warm_inc_runs if r["status"] == "ok"]
            ),
        }
        write_receipt(out_path, results)

        # 6. Warm single-shot repeats (apples-to-apples warm comparison against warm-incremental).
        warm_ss_runs = [
            run_live_scene(
                args.run_id,
                primary_doc_key,
                focus_ids,
                padding,
                None,
                None,
                work_dir,
                env,
                require_single_shot=True,
            )
            for _ in range(args.baseline_repeats)
        ]
        results["scenarios"]["warm-single-shot"] = {
            "repeats": warm_ss_runs,
            "holdSummary": summarize_samples(
                [r["primaryStall"]["longestApiHoldMs"] for r in warm_ss_runs if r["status"] == "ok"]
            ),
            "endToEndSummary": summarize_samples(
                [r["totalMs"] for r in warm_ss_runs if r["status"] == "ok"]
            ),
        }
        write_receipt(out_path, results)

        # 7. Post-edit incremental (real committed model mutation, checked exit & status).
        edit_script = work_dir / "edit-primary.cs"
        edit_script.write_text(EDIT_PRIMARY_SCRIPT, encoding="utf8")
        edit_receipt = run_script_checked(args.run_id, primary_doc_key, edit_script, env, "post-edit-mutate")
        post_edit_inc = run_live_scene(
            args.run_id, primary_doc_key, focus_ids, padding, args.slice_ms, args.slice_elements, work_dir, env
        )
        post_edit_inc["editReceipt"] = edit_receipt
        results["scenarios"]["post-edit-incremental"] = post_edit_inc
        write_receipt(out_path, results)

        # 8. Cold single-shot (close & reopen disposable copy so SessionAcquisition starts cold -> sessionHits=0).
        reopened_key, _reopened_open_id = reopen_primary_document(
            args.run_id, primary_session_id, primary_open_id, primary_doc_path, env
        )
        cold_ss = run_live_scene(
            args.run_id,
            reopened_key,
            focus_ids,
            padding,
            None,
            None,
            work_dir,
            env,
            require_single_shot=True,
        )
        results["scenarios"]["cold-single-shot"] = cold_ss
        write_receipt(out_path, results)

        gate = evaluate_gate(
            cold_single_shot=cold_ss,
            cold_incremental=cold_inc,
            warm_single_shot_repeats=warm_ss_runs,
            warm_incremental_repeats=warm_inc_runs,
            post_edit_incremental=post_edit_inc,
        )
        results["verdict"] = gate
        results["verdictLine"] = gate["verdictLine"]
        results["finishedAtUtc"] = utc_iso()
        write_receipt(out_path, results)
        print(gate["verdictLine"], flush=True)
        return 0 if gate["decision"] == "PASS_INCREMENTAL" else 1
    finally:
        td_code, td_out, td_err, td_ms = run_cmd(plan["teardownCommand"], env=env, timeout=300)
        results["teardown"] = {
            "exitCode": td_code,
            "elapsedMs": td_ms,
            "stdoutTail": td_out[-800:],
            "stderrTail": td_err[-800:],
        }
        write_receipt(out_path, results)
        shutil.rmtree(work_dir, ignore_errors=True)


def _fake_outcome(
    *,
    complete: Any = True,
    limit_reason: str | None = None,
    deferred: int | None = 0,
    elements: int = 10,
    longest_hold_ms: float | None = 120.0,
    cumulative_hold_ms: float | None = None,
    slice_count: int = 1,
    basis_validations: int = 1,
    ledger_touches: int = 10,
    session_hits: int = 0,
    native_geometry_calls: int = 10,
    empty_work: bool = False,
) -> dict[str, Any]:
    if empty_work:
        work: dict[str, Any] = {}
    else:
        work = {
            "sliceCount": slice_count,
            "basisValidations": basis_validations,
            "ledgerTouches": ledger_touches,
            "sessionHits": session_hits,
            "nativeGeometryCalls": native_geometry_calls,
            "memory": {
                "startPrivateBytes": 1_000_000,
                "endPrivateBytes": 1_100_000,
                "peakPrivateBytes": 1_200_000,
                "managedBytes": 500_000,
            },
            "phaseMilliseconds": {"plan": 10.0, "ledger": 2.0},
        }
        if longest_hold_ms is not None:
            work["longestApiHoldMilliseconds"] = longest_hold_ms
            work["cumulativeApiHoldMilliseconds"] = (
                longest_hold_ms if cumulative_hold_ms is None else cumulative_hold_ms
            )
    return {
        "kind": "executed",
        "result": {
            "kind": "immediate",
            "data": {
                "scene": {
                    "elements": elements,
                    "triangles": elements * 12,
                    "work": work,
                    "completeness": {
                        "complete": complete,
                        "limitReason": limit_reason,
                        "deferredCandidates": deferred,
                    },
                }
            },
        },
    }


def run_selftest() -> int:
    scope = scene_scope(list(range(1, 61)), DEFAULT_CONTEXT_PADDING_FT, MAX_TRIANGLES)

    # 1. Reject complete: null (exact B6 regression).
    null_complete = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=None), "", 11369.37)
    )
    assert null_complete["status"] == "invalid", null_complete
    assert "boolean" in (null_complete["error"] or ""), null_complete

    # 2. Reject empty work: {} — MUST NOT substitute wall_ms!
    empty_work = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, empty_work=True), "", 11369.37)
    )
    assert empty_work["status"] == "invalid", empty_work
    assert empty_work["primaryStall"]["longestApiHoldMs"] == 0.0, empty_work
    assert "work" in (empty_work["error"] or ""), empty_work

    # 3. Reject missing longestApiHoldMilliseconds — MUST NOT substitute wall_ms!
    missing_hold = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, longest_hold_ms=None), "", 5000.0)
    )
    assert missing_hold["status"] == "invalid", missing_hold
    assert "longestApiHoldMilliseconds" in (missing_hold["error"] or ""), missing_hold

    # 4. Reject non-zero subprocess exit immediately.
    nonzero_exit = run_scene_sequence(
        lambda _s: (1, _fake_outcome(complete=True), "boom stderr", 42.0)
    )
    assert nonzero_exit["status"] == "invalid", nonzero_exit
    assert "Non-zero subprocess exit code 1" in (nonzero_exit["error"] or ""), nonzero_exit

    # 5. Reject terminal "slice-budget-exhausted" immediately without looping.
    exhausted_calls = 0

    def exhausted_fn(step: int) -> tuple[int, Any, str, float]:
        nonlocal exhausted_calls
        exhausted_calls += 1
        return (
            0,
            _fake_outcome(
                complete=False,
                limit_reason="slice-budget-exhausted",
                deferred=4,
                elements=1,
                longest_hold_ms=0.5,
                session_hits=1,
                native_geometry_calls=0,
            ),
            "",
            25.0,
        )

    exhausted = run_scene_sequence(exhausted_fn)
    assert exhausted["status"] == "invalid", exhausted
    assert exhausted_calls == 1, exhausted_calls
    assert "slice-budget-exhausted" in (exhausted["error"] or ""), exhausted

    # 6. Reject stalled deferredCandidates (10 -> 10).
    stalled = run_scene_sequence(
        lambda step: (
            0,
            _fake_outcome(
                complete=False,
                limit_reason="slice-budget",
                deferred=10,
                elements=3,
                longest_hold_ms=100.0,
                session_hits=0,
                native_geometry_calls=3,
            ),
            "",
            150.0,
        )
    )
    assert stalled["status"] == "invalid", stalled
    assert stalled["sliceCount"] == 2, stalled
    assert "stalled" in (stalled["error"] or "").lower(), stalled

    # 7. Honest multi-slice pass + apples-to-apples evaluate_gate PASS_INCREMENTAL.
    cold_inc_steps = [
        (0, _fake_outcome(complete=False, limit_reason="slice-budget", deferred=6, elements=3, longest_hold_ms=210.0, session_hits=0, native_geometry_calls=3), "", 260.0),
        (0, _fake_outcome(complete=False, limit_reason="slice-budget", deferred=3, elements=6, longest_hold_ms=225.0, session_hits=3, native_geometry_calls=3), "", 280.0),
        (0, _fake_outcome(complete=True, limit_reason=None, deferred=0, elements=9, longest_hold_ms=190.0, session_hits=6, native_geometry_calls=3), "", 240.0),
    ]
    cold_inc = run_scene_sequence(lambda s: cold_inc_steps[s - 1])
    cold_inc["foregroundProbe"] = {"latencyMs": [45.0, 52.0], "failures": []}
    cold_inc["sceneScope"] = scope
    assert cold_inc["status"] == "ok", cold_inc
    assert cold_inc["sliceCount"] == 3, cold_inc
    assert cold_inc["primaryStall"]["longestApiHoldMs"] == 225.0, cold_inc
    assert cold_inc["primaryStall"]["cumulativeApiHoldMs"] == 625.0, cold_inc

    cold_ss = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, deferred=0, elements=9, longest_hold_ms=980.0, session_hits=0, native_geometry_calls=9), "", 1050.0),
        require_single_shot=True,
    )
    cold_ss["foregroundProbe"] = {"latencyMs": [940.0], "failures": []}
    cold_ss["sceneScope"] = scope
    assert cold_ss["status"] == "ok", cold_ss

    warm_inc_reps = []
    for hold in (18.0, 21.0, 19.5):
        r = run_scene_sequence(
            lambda _s, h=hold: (0, _fake_outcome(complete=True, deferred=0, elements=9, longest_hold_ms=h, session_hits=9, native_geometry_calls=0), "", h + 15.0)
        )
        r["foregroundProbe"] = {"latencyMs": [12.0], "failures": []}
        r["sceneScope"] = scope
        warm_inc_reps.append(r)

    warm_ss_reps = []
    for hold in (20.0, 22.0, 19.0):
        r = run_scene_sequence(
            lambda _s, h=hold: (0, _fake_outcome(complete=True, deferred=0, elements=9, longest_hold_ms=h, session_hits=9, native_geometry_calls=0), "", h + 15.0),
            require_single_shot=True,
        )
        r["foregroundProbe"] = {"latencyMs": [14.0], "failures": []}
        r["sceneScope"] = scope
        warm_ss_reps.append(r)

    post_edit = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, deferred=0, elements=10, longest_hold_ms=95.0, session_hits=9, native_geometry_calls=1), "", 130.0)
    )
    post_edit["foregroundProbe"] = {"latencyMs": [30.0], "failures": []}
    post_edit["sceneScope"] = scope

    passed = evaluate_gate(cold_ss, cold_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert passed["decision"] == "PASS_INCREMENTAL", passed
    assert passed["passed"] is True, passed
    assert passed["cold"]["holdReductionMs"] == 755.0, passed

    # 8. Reject contaminated "cold" run (sessionHits > 0) and failed foreground probe -> INVALID.
    contaminated_ss = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, deferred=0, elements=9, longest_hold_ms=980.0, session_hits=4, native_geometry_calls=5), "", 1050.0),
        require_single_shot=True,
    )
    contaminated_ss["foregroundProbe"] = {"latencyMs": [940.0], "failures": []}
    contaminated_ss["sceneScope"] = scope
    invalid_cold = evaluate_gate(contaminated_ss, cold_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert invalid_cold["decision"] == "INVALID", invalid_cold

    bad_probe_inc = dict(cold_inc)
    bad_probe_inc["foregroundProbe"] = {"latencyMs": [45.0], "failures": [{"exitCode": 1}]}
    bad_probe_inc["sceneScope"] = scope
    invalid_probe = evaluate_gate(cold_ss, bad_probe_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert invalid_probe["decision"] == "INVALID", invalid_probe

    # 9. Honest FAIL_GATE when cold incremental does NOT reduce longestApiHoldMilliseconds.
    slower_inc = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, deferred=0, elements=9, longest_hold_ms=1100.0, session_hits=0, native_geometry_calls=9), "", 1200.0)
    )
    slower_inc["foregroundProbe"] = {"latencyMs": [1050.0], "failures": []}
    slower_inc["sceneScope"] = scope
    failed_gate = evaluate_gate(cold_ss, slower_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert failed_gate["decision"] == "FAIL_GATE", failed_gate
    assert failed_gate["passed"] is False, failed_gate

    # 10. Deterministic focus subset: first N in fixture order, 0 = whole system, negative rejected.
    system_ids = [900 + i for i in range(501)]
    assert select_focus_ids(system_ids, 60) == system_ids[:60]
    assert select_focus_ids(system_ids, 0) == system_ids
    assert select_focus_ids(system_ids, 9999) == system_ids
    try:
        select_focus_ids(system_ids, -1)
        raise AssertionError("negative max_focus must be rejected")
    except ValueError:
        pass

    # 11. Gate refuses to compare scenarios that asked different scene questions (or recorded none).
    wider_ss = dict(cold_ss)
    wider_ss["sceneScope"] = scene_scope(list(range(1, 61)), 15.0, MAX_TRIANGLES)
    scope_mismatch = evaluate_gate(wider_ss, cold_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert scope_mismatch["decision"] == "INVALID", scope_mismatch
    assert "sceneScope" in scope_mismatch["verdictLine"], scope_mismatch
    other_focus_post_edit = dict(post_edit)
    other_focus_post_edit["sceneScope"] = scene_scope(list(range(2, 62)), DEFAULT_CONTEXT_PADDING_FT, MAX_TRIANGLES)
    assert evaluate_gate(cold_ss, cold_inc, warm_ss_reps, warm_inc_reps, other_focus_post_edit)["decision"] == "INVALID"
    unscoped_inc = {k: v for k, v in cold_inc.items() if k != "sceneScope"}
    unscoped = evaluate_gate(cold_ss, unscoped_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert unscoped["decision"] == "INVALID", unscoped
    assert passed["sceneScope"] == scope, passed

    # 12. Default plan records the calibrated Chadds SA 7 scope and slice limits.
    plan = build_plan(build_parser().parse_args(["--plan"]))
    assert plan["system"] == "SA 7", plan
    assert plan["focusElementCount"] == DEFAULT_MAX_FOCUS == 40, plan
    assert plan["totalSystemFocusCount"] == len(load_fixture_ids("SA 7")), plan
    assert plan["contextPaddingFt"] == 5.0 and plan["maxTriangles"] == 1_500_000, plan
    assert plan["sliceMaxMilliseconds"] == 500.0 and plan["sliceMaxElements"] == 800, plan
    assert plan["sceneScope"] == scene_scope(load_fixture_ids("SA 7")[:40], 5.0, MAX_TRIANGLES), plan
    overridden = build_plan(build_parser().parse_args(
        ["--plan", "--max-focus", "60", "--context-padding-ft", "7", "--slice-ms", "250", "--slice-elements", "300"]))
    assert overridden["focusElementCount"] == 60 and overridden["contextPaddingFt"] == 7.0, overridden
    assert overridden["sliceMaxMilliseconds"] == 250.0 and overridden["sliceMaxElements"] == 300, overridden
    for bad in (["--max-focus", "-1"], ["--context-padding-ft", "-1"], ["--slice-ms", "0"], ["--slice-elements", "0"]):
        try:
            build_plan(build_parser().parse_args(["--plan", *bad]))
            raise AssertionError(f"{bad} must be rejected")
        except ValueError:
            pass

    # 13. Chadds R25 j6-acq-3cd408229: every loaded candidate acquired (deferred 0, no limitReason) while 3 unloaded
    #     Revit links keep completeness.complete false (class "limited") is VALID and acquisition-complete.
    unloaded_links = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=False, limit_reason=None, deferred=0, elements=9, longest_hold_ms=980.0, session_hits=0, native_geometry_calls=9), "", 1050.0),
        require_single_shot=True,
    )
    assert unloaded_links["status"] == "ok", unloaded_links
    assert unloaded_links["acquisitionComplete"] is True, unloaded_links
    assert unloaded_links["finalCompleteness"]["complete"] is False, unloaded_links
    assert unloaded_links["finalCompleteness"]["limitReason"] is None, unloaded_links
    assert unloaded_links["finalCompleteness"]["deferredCandidates"] == 0, unloaded_links

    # 13b. A gate over unloaded-link scenarios (complete false, every candidate acquired) still passes.
    def unloaded(outcome_steps: list[dict[str, Any]], single: bool = False) -> dict[str, Any]:
        r = run_scene_sequence(lambda s: (0, outcome_steps[s - 1], "", 100.0), require_single_shot=single)
        r["foregroundProbe"] = {"latencyMs": [20.0], "failures": []}
        r["sceneScope"] = scope
        return r
    linked = dict(complete=False, limit_reason=None, deferred=0, elements=9)
    linked_gate = evaluate_gate(
        unloaded([_fake_outcome(**linked, longest_hold_ms=980.0, native_geometry_calls=9)], single=True),
        unloaded([
            _fake_outcome(complete=False, limit_reason="slice-budget", deferred=4, elements=5, longest_hold_ms=200.0),
            _fake_outcome(**linked, longest_hold_ms=210.0, session_hits=5, native_geometry_calls=4),
        ]),
        [unloaded([_fake_outcome(**linked, longest_hold_ms=h, session_hits=9, native_geometry_calls=0)], single=True) for h in (20.0, 22.0)],
        [unloaded([_fake_outcome(**linked, longest_hold_ms=h, session_hits=9, native_geometry_calls=0)]) for h in (18.0, 21.0)],
        unloaded([_fake_outcome(**{**linked, "elements": 10}, longest_hold_ms=95.0, session_hits=9, native_geometry_calls=1)]),
    )
    assert linked_gate["decision"] == "PASS_INCREMENTAL", linked_gate
    assert linked_gate["finalScene"]["completeness"]["complete"] is False, linked_gate

    # 14. Deferred candidates without a limitReason are dishonest (Astra B6) -> INVALID, as is an incomplete slice
    #     with an unknown deferred count and no limitReason.
    for unexplained in (
        _fake_outcome(complete=False, limit_reason=None, deferred=4, elements=5),
        _fake_outcome(complete=False, limit_reason=None, deferred=None, elements=5),
    ):
        rejected = run_scene_sequence(lambda _s, o=unexplained: (0, o, "", 300.0))
        assert rejected["status"] == "invalid", rejected
        assert "limitReason" in (rejected["error"] or ""), rejected
        assert rejected["acquisitionComplete"] is False, rejected

    # 15. Cold single-shot and cold incremental must acquire the same final scene (elements and triangles).
    short_ss = run_scene_sequence(
        lambda _s: (0, _fake_outcome(complete=True, deferred=0, elements=8, longest_hold_ms=980.0, session_hits=0, native_geometry_calls=8), "", 1050.0),
        require_single_shot=True,
    )
    short_ss["foregroundProbe"] = {"latencyMs": [940.0], "failures": []}
    short_ss["sceneScope"] = scope
    mismatch = evaluate_gate(short_ss, cold_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert mismatch["decision"] == "INVALID", mismatch
    assert "elements" in mismatch["verdictLine"], mismatch
    fewer_triangles = dict(cold_ss)
    fewer_triangles["triangles"] = cold_inc["triangles"] - 12
    tri_mismatch = evaluate_gate(fewer_triangles, cold_inc, warm_ss_reps, warm_inc_reps, post_edit)
    assert tri_mismatch["decision"] == "INVALID" and "triangles" in tri_mismatch["verdictLine"], tri_mismatch

    # 16. A slice that answers fewer elements than the slice before it lost prior progress, even as the final slice.
    shrinking = [
        _fake_outcome(complete=False, limit_reason="slice-budget", deferred=4, elements=9),
        _fake_outcome(complete=True, limit_reason=None, deferred=0, elements=7),
    ]
    lost = run_scene_sequence(lambda s: (0, shrinking[s - 1], "", 100.0))
    assert lost["status"] == "invalid" and "lost prior progress: elements 9 -> 7" in (lost["error"] or ""), lost

    # 17. Detached >30 s `pea host call` re-attaches with --action-id and accumulates wall time,
    #     while non-detached exit-1 failures still fail immediately without retry.
    uid = "c739db88-dbfa-4728-ad01-05e6ac59b215"
    seen_argvs: list[list[str]] = []

    def fake_detached_runner(argv: list[str]) -> tuple[int, str, str, float]:
        seen_argvs.append(argv)
        if len(seen_argvs) == 1:
            return (1, "", f"{uid}: detached: this client stopped waiting; the run is not cancelled", 30100.0)
        return (0, json.dumps(_fake_outcome(complete=True, longest_hold_ms=42000.0)), "", 12400.0)

    rc, out_s, _err_s, total_wall = call_pea_host_with_reattach(["pea", "host", "call"], env={}, runner=fake_detached_runner)
    assert rc == 0 and total_wall == 42500.0, (rc, total_wall)
    assert seen_argvs[1] == ["pea", "host", "call", "--action-id", uid], seen_argvs
    assert parse_last_json(out_s)["kind"] == "executed"

    fail_calls = 0

    def fake_real_fail(_argv: list[str]) -> tuple[int, str, str, float]:
        nonlocal fail_calls
        fail_calls += 1
        return (1, "", "boom: refused", 25.0)

    rc_fail, _, _, _ = call_pea_host_with_reattach(["pea", "host", "call"], env={}, runner=fake_real_fail)
    assert rc_fail == 1 and fail_calls == 1, (rc_fail, fail_calls)

    print(
        json.dumps(
            {
                "selftest": "ok",
                "cases": 17,
                "lostProgressError": lost["error"],
                "unloadedLinksLine": linked_gate["verdictLine"],
                "sceneMismatchLine": mismatch["verdictLine"],
                "scopeMismatchLine": scope_mismatch["verdictLine"],
                "passedLine": passed["verdictLine"],
                "invalidColdLine": invalid_cold["verdictLine"],
                "failedGateLine": failed_gate["verdictLine"],
            },
            indent=2,
        )
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="J6 Protect designing measurement runner (Chadds R25).")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", "--dry-run", dest="plan", action="store_true", help="Print execution plan JSON without launching Revit.")
    mode.add_argument("--selftest", action="store_true", help="Run deterministic honesty & gate self-tests on Linux.")
    mode.add_argument("--run", action="store_true", help="Execute full single-job measurement on windows-desk.")
    parser.add_argument("--model", default=None, help=f"Path to {DEFAULT_MODEL_NAME}")
    parser.add_argument("--system", default=DEFAULT_SYSTEM, help="Pinned Chadds system in fixture.json (default: SA 7)")
    parser.add_argument("--baseline-repeats", type=int, default=3, help="Warm repeats for noise band (default: 3)")
    parser.add_argument("--max-focus", type=int, default=DEFAULT_MAX_FOCUS,
                        help=f"First N system ids in fixture order as focus; 0 = all (default: {DEFAULT_MAX_FOCUS})")
    parser.add_argument("--context-padding-ft", type=float, default=DEFAULT_CONTEXT_PADDING_FT,
                        help=f"Scene context reach in ft; Scene.Write floors detailed reach at 5 (default: {DEFAULT_CONTEXT_PADDING_FT:g})")
    parser.add_argument("--slice-ms", type=float, default=DEFAULT_SLICE_MS,
                        help=f"Incremental slice max uncached acquisition time in ms; warm replay spends none (default: {DEFAULT_SLICE_MS:g})")
    parser.add_argument("--slice-elements", type=int, default=DEFAULT_SLICE_ELEMENTS,
                        help=f"Incremental slice max newly acquired elements (default: {DEFAULT_SLICE_ELEMENTS})")
    parser.add_argument("--run-id", default="j6-acquire", help="tools/acceptance.py run id (default: j6-acquire)")
    parser.add_argument("--out", default=None, help="Output JSON receipt path")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.selftest:
        return run_selftest()
    if args.plan:
        print(json.dumps(build_plan(args), indent=2))
        return 0
    return run_live(args)


if __name__ == "__main__":
    raise SystemExit(main())
