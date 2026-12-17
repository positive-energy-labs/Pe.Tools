"""Deterministic negatives for the J1 rehearsal judge. Pure files, no Revit, no mocks:

    python3 tools/rehearse_probe_selftest.py

Builds one complete synthetic run (all seven arms, the shapes the R25 fixtures and the ex1/worker drivers write) and
proves `tools/rehearse_probe.py check` accepts it with exit 0. Then, on a fresh copy each time, applies one defect and
proves the judge rejects it with the exact named reason code, while run.json still records process exit code 0.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import rehearse_probe as rp  # noqa: E402

SHA = "ab" * 32
OTHER = "cd" * 32


def common(arm: str, **extra: Any) -> dict:
    return {
        "arm": arm, "status": "measured", "error": None, "swallowed_exceptions": 0, "try_swallow_detected": False,
        "exceptions_captured": [{"field": "connector.flow", "type": "Autodesk.Revit.Exceptions.InvalidOperationException",
                                 "message": "kept as data, not a refusal"}],
        "timings": {"dispatch_ms": 4100.0, "startup_ms": 38000.0, "model_open_ms": 2600.0, "actual_work_ms": 910.5,
                    "a_regenerate_ms": 12.0, "b_commit_ms": 30.0, "b_rollback_ms": 8.0},
        "memory": {"private_bytes_before": 1_900_000_000, "private_bytes_after": 1_950_000_000, "private_bytes_peak": 1_990_000_000,
                   "managed_bytes_before": 210_000_000, "managed_bytes_after": 214_000_000},
        **extra,
    }


def system(flow: float, well: bool) -> dict:
    return {"id": 10163824, "name": "EX 1", "is_well_connected": well, "flow_cfm": flow, "sections_count": 2,
            "critical_path": [1, 2], "pressure_loss_critical_path_inwg": 0.12861, "base_equipment_id": 10163852,
            "sections": [{"index": 0, "number": 1, "flow_cfm": flow, "total_pressure_loss_inwg": 0.1, "element_ids": [1]},
                         {"index": 1, "number": 2, "flow_cfm": flow, "total_pressure_loss_inwg": 0.02,
                          "element_ids": [2, {"exception": "kept"}][:1]}]}


def stage(s: str, harm: bool | None = None) -> dict:
    body = {"model_sha256": SHA, "counters": {"elements": 12, "ducts": 5, "placeholders": 0, "fittings": 4, "connectors": 26},
            "restored_clean": None if s == "C" else True, "is_modified_after": s == "C",
            "transaction_statuses": {"transaction_commit": "Committed"} if s != "A" else {"sub_rollback": "RolledBack"}}
    if harm is not None:
        body["ex_system"] = system(0.0 if harm else 444.0, not harm)
        body["system_before"] = system(444.0, True)
        body["harm"] = {"fired": harm, "reason": "would leave EX 1 with no way for its air: not well connected" if harm else None,
                        "inputs_complete": True}
    return body


def good_run(root: Path) -> None:
    arms = {
        "1a-placement": common("1a-placement", stages={s: stage(s) for s in rp.STAGES}, restored_clean=True,
                               counters={"elements": 12, "fittings": 4, "connectors": 26},
                               parity={"counts": {"a_match": 400, "b_match": 398, "b_mismatch": 2}, "unsettled": [
                                   {"path": "systems[PE Rehearsal SA].flow_cfm", "a": 0, "b": 200, "c": 200, "a_vs_c": "mismatch", "b_vs_c": "match"}]}),
        "1b-synthetic": common("1b-synthetic", stages={"A": stage("A", False), "B": stage("B", True), "C": stage("C", True)},
                               restored_clean=True, counters={"elements": 3, "fittings": 1, "connectors": 5}),
        "1b-ex1": common("1b-ex1", stages={"A": stage("A", False), "B": stage("B", True), "C": stage("C", True)},
                         restored_clean=True, counters={"elements": 40, "fittings": 9, "connectors": 88},
                         harm_by_stage={"A": False, "B": True, "C": True}),
        "2-borrow": common("2-borrow", baseline={"owned_count": 0, "scanned": 5400},
                           cases=[{"case": "a-existing-edit", "method": "regenerate_rollback", "new_owned": [311], "borrowed": True}],
                           positive_control={"case": "d-positive-control", "owned_count": 1, "existing_owned": True},
                           counters={"ownership_census": 5400, "scanned": 5400, "cases": 6}),
        "3-delta": common("3-delta", mutations=[{"mutation": "1-type-parameter", "revit_event": {"missed_ids": [401], "false_positive_ids": []}}],
                          counters={"elements": 5200, "mutations": 5}),
        "4-dirty-loop": common("4-dirty-loop", restored_clean=True, lost_user_edits=0, phantom_obstacles=0,
                               iterations=[{"i": i, "ms": 800.0 + i, "private_bytes": 1_950_000_000 + i, "managed_bytes": 210_000_000,
                                            "route_refusal": None, "revision": 40 + i} for i in range(20)],
                               latency_ms={"p50": 810, "p95": 818, "max": 819, "n": 20},
                               counters={"iterations": 20, "elements": 30, "route_reused": 0, "route_not_reused": 20}),
        "5-worker": common("5-worker", models={"in_place_sha256": SHA, "worker_sha256": SHA},
                           options=[{"option": n} for n in (1, 2, 3)], counters={"options": 3},
                           cancellation={"checked": True, "clean": True, "cancel_receipt": {"status": "failed", "kind": "refused"}},
                           worker_teardown={"stopped": True, "surviving_pids": [], "worker_pid": 4242}),
    }
    w = arms["5-worker"]
    w["timings"].update(option_1_ms=21000.0, option_2_ms=20500.0, option_3_ms=20100.0, cancel_ms=3100.0, shutdown_ms=9000.0)
    w["memory"]["post_shutdown_private_bytes"] = 2_100_000_000
    root.mkdir(parents=True, exist_ok=True)
    rp.write(root, "run.json", {"run": "selftest", "verb": "nunit", "exit_code": 0, "arms": list(arms)})
    rp.write(root, "teardown.json", {"clean": True, "surviving_pids": [], "revit_before": [], "revit_after": []})
    for name, body in arms.items():
        rp.write(root, f"arm-{name}.json", body)


def edit(rel: str, change: Callable[[Any], Any]) -> Callable[[Path], None]:
    def apply(root: Path) -> None:
        path = root / rel
        body = json.loads(path.read_text(encoding="utf8"))
        change(body)  # every defect edits in place; a popped value must never replace the body
        path.write_text(json.dumps(body), encoding="utf8")
    return apply


def drop(rel: str) -> Callable[[Path], None]:
    return lambda root: (root / rel).unlink()


def pop(path: str) -> Callable[[dict], None]:
    *head, last = path.split(".")
    return lambda b: rp.dig(b, ".".join(head)).pop(last) if head else b.pop(last)


def put(path: str, value: Any) -> Callable[[dict], None]:
    *head, last = path.split(".")
    return lambda b: (rp.dig(b, ".".join(head)) if head else b).__setitem__(last, value)


A1, B1, X1, A2, A3, A4, A5 = ("arm-1a-placement.json", "arm-1b-synthetic.json", "arm-1b-ex1.json", "arm-2-borrow.json",
                              "arm-3-delta.json", "arm-4-dirty-loop.json", "arm-5-worker.json")

# name -> (defect, expected reason code). Numbering follows the spec's ten rejection classes.
NEGATIVES: dict[str, tuple[Callable[[Path], None], str]] = {
    "1-status-refused": (edit(A2, put("status", "refused")), "arm-refused"),
    "1-status-gap": (edit(A3, put("status", "gap")), "arm-refused"),
    "1-error-field": (edit(A1, put("error", "System.InvalidOperationException: transaction failed")), "arm-refused"),
    "1-nested-refusal": (edit(A4, lambda b: b["iterations"][7].update(route_refusal="UNKNOWN: stale observation")), "arm-refused"),
    "1-nested-gap-status": (edit(X1, lambda b: b["stages"]["B"].update(status="gap", reason="OutsideReach")), "arm-refused"),
    "2-swallowed-count": (edit(A1, put("swallowed_exceptions", 3)), "swallowed-exception"),
    "2-try-swallow": (edit(X1, put("try_swallow_detected", True)), "swallowed-exception"),
    "2-undeclared": (edit(A3, pop("swallowed_exceptions")), "swallowed-exception"),
    "3-missing-elements": (edit(A1, lambda b: b["stages"]["C"]["counters"].pop("elements")), "missing-counter"),
    "3-missing-fittings": (edit(B1, lambda b: b["stages"]["A"]["counters"].pop("fittings")), "missing-counter"),
    "3-missing-connectors": (edit(X1, lambda b: b["stages"]["B"]["counters"].pop("connectors")), "missing-counter"),
    "3-missing-ownership-census": (edit(A2, lambda b: b["counters"].pop("ownership_census")), "missing-counter"),
    "3-missing-ram": (edit(A3, lambda b: b["memory"].pop("private_bytes_after")), "missing-counter"),
    "3-short-loop": (edit(A4, lambda b: b.update(iterations=b["iterations"][:19])), "missing-counter"),
    "4-missing-dispatch": (edit(A1, lambda b: b["timings"].update(dispatch_ms=None)), "missing-timing"),
    "4-missing-startup": (edit(A5, lambda b: b["timings"].pop("startup_ms")), "missing-timing"),
    "4-negative-model-open": (edit(A2, lambda b: b["timings"].update(model_open_ms=-1)), "missing-timing"),
    "4-collapsed": (edit(A3, lambda b: b["timings"].update(dispatch_ms=5000, startup_ms=5000, model_open_ms=5000, actual_work_ms=5000)),
                    "collapsed-timing"),
    "5-teardown-not-clean": (edit("teardown.json", put("clean", False)), "uncleaned-helper"),
    "5-surviving-pid": (edit("teardown.json", put("surviving_pids", [9312])), "uncleaned-helper"),
    "5-no-teardown": (drop("teardown.json"), "uncleaned-helper"),
    "5-worker-left-running": (edit(A5, lambda b: b["worker_teardown"].update(stopped=False, surviving_pids=[4242])), "uncleaned-helper"),
    "6-no-positive-control": (edit(A2, lambda b: b["positive_control"].update(owned_count=0)), "missing-positive-control"),
    "6-positive-control-absent": (edit(A2, pop("positive_control")), "missing-positive-control"),
    "7-stage-a-residue": (edit(A1, lambda b: b["stages"]["A"].update(restored_clean=False)), "unconfirmed-rollback"),
    "7-stage-b-unconfirmed": (edit(X1, lambda b: b["stages"]["B"].pop("restored_clean")), "unconfirmed-rollback"),
    "7-lost-user-edit": (edit(A4, put("lost_user_edits", 1)), "unconfirmed-rollback"),
    "7-phantom-obstacle": (edit(A4, put("phantom_obstacles", 2)), "unconfirmed-rollback"),
    "7-loop-not-restored": (edit(A4, put("restored_clean", False)), "unconfirmed-rollback"),
    "8-model-bytes-differ": (edit(A1, lambda b: b["stages"]["B"].update(model_sha256=OTHER)), "model-mismatch"),
    "8-model-hash-missing": (edit(X1, lambda b: b["stages"]["C"].pop("model_sha256")), "model-mismatch"),
    "8-worker-basis-differs": (edit(A5, lambda b: b["models"].update(worker_sha256=OTHER)), "model-mismatch"),
    "9-no-harm-verdict": (edit(X1, lambda b: b["stages"]["B"].pop("harm")), "missing-harm-verdict"),
    "9-harm-undecided": (edit(B1, lambda b: b["stages"]["A"]["harm"].update(fired=None)), "missing-harm-verdict"),
    "9-missing-system-field": (edit(X1, lambda b: b["stages"]["A"]["ex_system"].pop("is_well_connected")), "missing-system-fields"),
    "10-no-cancel-check": (edit(A5, pop("cancellation")), "missing-cancel-check"),
    "10-no-cancel-time": (edit(A5, lambda b: b["timings"].pop("cancel_ms")), "missing-cancel-check"),
    "10-no-post-shutdown-memory": (edit(A5, lambda b: b["memory"].pop("post_shutdown_private_bytes")), "missing-post-shutdown-memory"),
    "missing-arm-file": (drop(A3), "missing-arm"),
    "unreadable-arm": (lambda root: (root / A2).write_text("{not json", encoding="utf8"), "unreadable-artifact"),
}


def cli(root: Path) -> int:
    """The real CLI, so the exit code itself is proven (not only the function's verdict)."""
    return subprocess.run([sys.executable, str(HERE / "rehearse_probe.py"), "check", str(root)], capture_output=True, check=False).returncode


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="rehearse-selftest-") as tmp:
        good = Path(tmp) / "good"
        good_run(good)
        verdict = rp.check(good)
        assert verdict["verdict"] == "PASS", verdict["problems"]
        assert cli(good) == 0, "check CLI must exit 0 on a complete valid run"
        print(f"good run: PASS, exit 0 ({len(verdict['arms'])} arms)")
        for name, (defect, code) in NEGATIVES.items():
            bad = Path(tmp) / name
            good_run(bad)
            defect(bad)
            run = json.loads((bad / "run.json").read_text(encoding="utf8"))
            assert run["exit_code"] == 0, f"{name}: the defect must ride on a recorded exit code 0"
            v = rp.check(bad)
            hits = [x for x in v["problems"] if x["code"] == code]
            assert v["verdict"] == "REJECT" and hits, f"{name}: expected {code} in {v['problems']}"
            assert cli(bad) == 1, f"{name}: check CLI must exit 1"
            print(f"{name}: REJECT {code} · {hits[0]['detail']}")
        unused = set(rp.REASONS) - {code for _, code in NEGATIVES.values()}
        assert not unused, f"reason codes no negative proves: {sorted(unused)}"
        # A recorded native exception and a deliberate cancel receipt are evidence, not refusals (asserted by the good run).
        assert rp.harm_of(system(444.0, True), system(0.0, False))["fired"] is True
        assert rp.harm_of(system(444.0, True), system(444.0, True))["fired"] is False
    print(f"rehearse_probe selftest ok ({len(NEGATIVES)} negatives rejected for their named reason, every code covered; good run accepted)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
