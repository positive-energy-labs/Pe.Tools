"""Check that scoped default quarantine prevents the Revit 2026 unsigned add-in prompt."""

import subprocess
from pathlib import Path

from sdk_unwind_support import acceptance_state, journey, load_acceptance, read_json, require

PROMPT = "Security - Unsigned Add-In"


def validate_plan(plan):
    shape = plan.get("result", {}).get("shape", {})
    require(plan.get("exitCode") == 0 and plan["result"]["phase"] == "planned"
            and shape.get("quarantine") is True and shape.get("quarantineScope") == "process",
            "The SDK plan has not certified process-only default quarantine")


def check(observe):
    control = observe("j3-positive-control")
    require(control["year"] == "2026" and control["title"] == PROMPT and control["addinSha256"],
            "The same unsigned add-in must demonstrate the prompt in a control boot")
    validate_plan(observe("j3-plan"))
    start = observe("j3-start")
    dialogs = observe("j3-dialogs")
    require(start["exitCode"] == 0 and start["result"]["session"]["case"] == "controlled-active",
            "The default did not boot a controlled Revit process")
    require(str(start["resolved"]["year"]) == "2026", "The session did not run Revit 2026")
    require(dialogs["exitCode"] == 0
            and dialogs["result"]["pid"] == start["result"]["session"]["process"]["pid"],
            "Dialog census observed a different process")
    require(PROMPT not in str(start.get("diagnostics")) and all(
        window["title"] != PROMPT for window in dialogs["result"]["windows"]
    ), "The controlled start showed the unsigned add-in prompt")


def native(args, verify):
    require(args.positive_control, "Supply an independent unsigned-add-in positive control")
    require(args.fixture_addin and args.fixture_addin.is_file(), "Supply the approved unsigned add-in fixture")
    control = read_json(args.positive_control)
    accept = load_acceptance()
    state = acceptance_state(accept, args.run)
    require(control["year"] == "2026" and control["title"] == PROMPT
            and control["addinSha256"].casefold() == accept.sha256_file(args.fixture_addin),
            "The current unsigned add-in differs from the prompt-producing fixture")
    require(state["hostOnly"] and not state["sessions"], "Use a fresh host-only acceptance run")
    ev = accept.run_dir(args.run) / "ev"
    locked = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "@(Get-Process LockApp,LogonUI -ErrorAction SilentlyContinue).Count"],
        capture_output=True, text=True, check=True,
    )
    require(locked.stdout.strip() == "0", "Display blocked")
    sid = f"acc-{args.run}"
    argv = ["session", "start", "--id", sid, "--year", "2026", "--background"]
    # The scope field is provisional until the quarantine design decision is settled.
    validate_plan(accept.sdk(args.run, "j3-plan", [*argv, "--plan"]))
    accept.require_setup_admission("revit-drive", args.wait_admission)
    state["sessions"].append(sid)
    accept.save(args.run, state)
    started = accept.sdk(args.run, "j3-start", argv)
    require(started.get("exitCode") == 0, "Start did not complete; preserve its receipt and use acceptance teardown")
    accept.sdk(args.run, "j3-dialogs", ["session", "dialogs", "--id", sid])
    verify(lambda name: control if name == "j3-positive-control" else read_json(ev / f"{name}.json"))
    print(f"OBSERVED: assertions passed at {state['commit']}")


def configure(parser):
    parser.add_argument("--run", help="Fresh host-only acceptance run")
    parser.add_argument("--positive-control", type=Path)
    parser.add_argument("--fixture-addin", type=Path)
    parser.add_argument("--wait-admission", type=float, default=15)


if __name__ == "__main__":
    journey(check, {
        "j3-positive-control": {"year": "2026", "title": PROMPT, "addinSha256": "fixture"},
        "j3-plan": {"exitCode": 0, "result": {"phase": "planned",
                                            "shape": {"quarantine": True, "quarantineScope": "process"}}},
        "j3-start": {"exitCode": 0, "resolved": {"year": 2026},
                     "result": {"session": {"case": "controlled-active", "process": {"pid": 42}}}},
        "j3-dialogs": {"exitCode": 0, "result": {"pid": 42, "windows": []}},
    }, native, configure)
