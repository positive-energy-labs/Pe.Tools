"""Check that the foreground checkout's default prevents the Revit 2026 unsigned add-in prompt."""

import json
import os
import subprocess
from pathlib import Path, PureWindowsPath
from xml.etree import ElementTree

from sdk_unwind_support import CHECKOUT, acceptance_state, journey, load_acceptance, read_json, require

PROMPT = "Security - Unsigned Add-In"
BOOT_LOG_LIMIT = 20000
PARTNERS = CHECKOUT.parent / "Pe.Tools" / ".artifacts" / "runs" / "sdk-unwind-20261202" / "PARTNERS.md"


def validate_plan(plan):
    result = plan.get("result") or {}
    shape = result.get("shape") or {}
    require(plan.get("exitCode") == 0 and result.get("phase") == "planned"
            and shape.get("payload") == "checkout" and shape.get("posture") == "foreground"
            and shape.get("quarantine") is True,
            "The SDK did not plan default quarantine for a foreground checkout")
    require(not any(row.get("code") == "session.quarantined" for row in plan.get("diagnostics", [])),
            "The default boot would join an existing quarantine")


def observe_registered_addin(manifest, root, hash_file):
    root = root.resolve(strict=True)
    manifest = manifest.resolve(strict=True)
    require(manifest.parent == root and manifest.suffix.casefold() == ".addin",
            "Use a fixture already registered in the Revit 2026 add-in directory")
    entries = ElementTree.parse(manifest).getroot().findall("AddIn")
    require(len(entries) == 1, "Use a manifest for exactly one unsigned fixture add-in")
    entry = entries[0]
    name = (entry.findtext("Name") or "").strip()
    assembly = (root / (entry.findtext("Assembly") or "").strip()).resolve(strict=True)
    require(name and assembly.is_file() and assembly.suffix.casefold() == ".dll",
            "Use a named fixture with a discoverable DLL")
    return {"discoveryRoot": str(root), "name": name, "manifestPath": str(manifest),
            "manifestSha256": hash_file(manifest), "assemblyPath": str(assembly),
            "assemblySha256": hash_file(assembly)}


def require_control_plan(plan, discovery_root):
    result = plan.get("result") or {}
    shape = result.get("shape") or {}
    require(plan.get("exitCode") == 0 and result.get("phase") == "planned"
            and shape.get("payload") == "checkout" and shape.get("posture") == "foreground"
            and shape.get("quarantine") is False and discovery_root.name == "2026",
            "Control must have an effective quarantine-off plan for a foreground Revit 2026 checkout")


def require_control(control, fixture, discovery_root):
    require_control_plan(control["plan"], discovery_root)
    require(control["fixture"] == fixture, "Control did not use the same discoverable manifest and assembly")
    control_start = control["start"]
    dialogs = control["dialogs"]
    require(control_start["exitCode"] != 0 and any(
        diagnostic.get("code") == "session.boot-blocked" for diagnostic in control_start["diagnostics"]
    ) and dialogs["exitCode"] == 0 and dialogs["result"]["id"] == control_start["result"]["id"],
            "Control did not capture a blocked boot and its own dialogs")
    marker = fixture["name"].casefold()
    require(any(
        window["title"] == PROMPT and marker in " ".join(
            [*window.get("childTexts", []), *window.get("body", [])]
        ).casefold() for window in dialogs["result"]["windows"]
    ), "Control did not show the unsigned prompt for this fixture")


def check(observe):
    validate_plan(observe("j3-plan"))
    require(observe("j3-seat-slot")["agreement"].strip(), "Missing recorded J3 slot")
    fixture = observe("j3-fixture")
    discovery_root = PureWindowsPath(fixture["discoveryRoot"])
    require(discovery_root.parts[-4:] == ("Autodesk", "Revit", "Addins", "2026")
            and PureWindowsPath(fixture["manifestPath"]).parent == discovery_root
            and fixture["manifestSha256"] and fixture["assemblySha256"],
            "Missing the registered Revit 2026 fixture bytes")
    control = observe("j3-positive-control")
    require_control(control, fixture, discovery_root)
    stop = observe("j3-control-stop")
    require(stop["exitCode"] == 0 and stop["result"]["phase"] == "stopped"
            and stop["result"]["id"] == control["start"]["result"]["id"],
            "The positive control did not stop before the default boot")
    start = observe("j3-start")
    active = start["result"]["session"]
    require(start["exitCode"] == 0 and active["case"] == "controlled-active" and active["year"] == 2026,
            "The default did not boot a controlled Revit 2026 process")
    require(active["shape"]["quarantine"] is True and active["id"] != control["start"]["result"]["id"],
            "Use a fresh boot under default quarantine")
    require(not any(row.get("code") == "session.quarantined" for row in start.get("diagnostics", [])),
            "The default boot joined another session's quarantine")
    dialogs = observe("j3-dialogs")
    require(dialogs["exitCode"] == 0 and dialogs["result"]["id"] == active["id"]
            and dialogs["result"]["pid"] == active["process"]["pid"],
            "Dialog census observed a different process")
    log = observe("j3-boot-log")
    events = log["result"]["events"]
    require(log["exitCode"] == 0 and log["result"]["id"] == active["id"]
            and log["result"]["tail"] == BOOT_LOG_LIMIT and 0 < len(events) < BOOT_LOG_LIMIT,
            "Missing complete public journal for the new session")
    require(PROMPT not in str(start.get("diagnostics")) and all(PROMPT not in event for event in events)
            and all(window["title"] != PROMPT for window in dialogs["result"]["windows"]),
            "The controlled start showed the unsigned add-in prompt")


def require_slot(agreement):
    require(agreement and "2026" in agreement and "J3" in agreement
            and agreement in PARTNERS.read_text(encoding="utf8").splitlines(),
            "Supply the PARTNERS.md line recording the seat root's J3 Revit 2026 slot agreement")


def native(args, verify):
    require(args.fixture_addin, "Supply the approved registered unsigned fixture .addin manifest")
    require_slot(args.seat_slot)
    require(not os.environ.get("PE_REVIT_ADDINS_ROOT"), "Use Revit's actual add-in discovery directory")
    root = Path(os.environ["APPDATA"]) / "Autodesk" / "Revit" / "Addins" / "2026"
    accept = load_acceptance()
    state = acceptance_state(accept, args.run)
    require(state["hostOnly"] and not state["sessions"], "Use a fresh host-only acceptance run")
    ev = accept.run_dir(args.run) / "ev"
    locked = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "@(Get-Process LockApp,LogonUI -ErrorAction SilentlyContinue).Count"],
        capture_output=True, text=True, check=True,
    )
    require(locked.stdout.strip() == "0", "Display blocked")
    sid = f"acc-{args.run}"
    argv = ["session", "start", "--id", sid, "--year", "2026"]
    control_id = f"{sid}-control"
    control_argv = ["session", "start", "--id", control_id, "--year", "2026", "--no-quarantine"]
    staged = observe_registered_addin(args.fixture_addin, root, accept.sha256_file)
    (ev / "j3-fixture.json").write_text(json.dumps(staged), encoding="utf8")
    (ev / "j3-seat-slot.json").write_text(json.dumps({"agreement": args.seat_slot}), encoding="utf8")
    accept.require_setup_admission("revit-drive", args.wait_admission)
    require_slot(args.seat_slot)
    plan = accept.sdk(args.run, "j3-control-plan", [*control_argv, "--plan"])
    require_control_plan(plan, PureWindowsPath(root))
    state["sessions"].append(control_id)
    accept.save(args.run, state)
    try:
        start = accept.sdk(args.run, "j3-control-start", control_argv)
        dialogs = accept.sdk(args.run, "j3-control-dialogs", ["session", "dialogs", "--id", control_id])
        control = {"plan": plan, "start": start, "dialogs": dialogs, "fixture": staged}
        (ev / "j3-positive-control.json").write_text(json.dumps(control), encoding="utf8")
        require_control(control, staged, PureWindowsPath(root))
    finally:
        # The control has no documents. Close its owned process via the SDK without pressing the prompt.
        stop = accept.sdk(args.run, "j3-control-stop", ["session", "stop", "--id", control_id,
                                                       "--unsaved", "discard", "--force"])
        require(stop.get("exitCode") == 0 and stop.get("result", {}).get("phase") == "stopped",
                "Control did not stop. Preserve custody and use acceptance teardown")
    require(observe_registered_addin(args.fixture_addin, root, accept.sha256_file) == staged,
            "The fixture changed between control and default boots")
    accept.require_setup_admission("revit-drive", args.wait_admission)
    require_slot(args.seat_slot)
    validate_plan(accept.sdk(args.run, "j3-plan", [*argv, "--plan"]))
    state = acceptance_state(accept, args.run)
    state["sessions"].remove(control_id)
    state["sessions"].append(sid)
    accept.save(args.run, state)
    started = accept.sdk(args.run, "j3-start", argv)
    require(started.get("exitCode") == 0, "Start did not complete; preserve its receipt and use acceptance teardown")
    accept.sdk(args.run, "j3-dialogs", ["session", "dialogs", "--id", sid])
    accept.sdk(args.run, "j3-boot-log", ["session", "logs", "--id", sid, "--tail", str(BOOT_LOG_LIMIT)])
    verify(lambda name: read_json(ev / f"{name}.json"))
    print(f"OBSERVED: assertions passed at {state['commit']}")


def configure(parser):
    parser.add_argument("--run", help="Fresh host-only acceptance run")
    parser.add_argument("--fixture-addin", type=Path, help="Approved manifest already registered in Revit 2026")
    parser.add_argument("--seat-slot", help="Exact PARTNERS.md line recording the seat root's J3 slot agreement")
    parser.add_argument("--wait-admission", type=float, default=15)


def fixture():
    root = "C:/isolated-profile/Autodesk/Revit/Addins/2026"
    addin = {"discoveryRoot": root, "name": "Fixture add-in", "manifestPath": root + "/Fixture.addin",
             "manifestSha256": "manifest", "assemblyPath": root + "/Fixture.dll", "assemblySha256": "assembly"}
    shape = {"quarantine": True, "payload": "checkout", "posture": "foreground"}
    return {
        "j3-seat-slot": {"agreement": "Fixture J3 Revit 2026 slot agreed by seat root"},
        "j3-fixture": addin,
        "j3-positive-control": {
            "fixture": addin,
            "plan": {"exitCode": 0, "result": {"phase": "planned", "shape": {**shape, "quarantine": False}}},
            "start": {"exitCode": 1, "result": {"id": "control"}, "diagnostics": [{"code": "session.boot-blocked"}]},
            "dialogs": {"exitCode": 0, "result": {"id": "control", "windows": [{"title": PROMPT, "childTexts": [addin["name"]]}]}},
        },
        "j3-control-stop": {"exitCode": 0, "result": {"id": "control", "phase": "stopped"}},
        "j3-plan": {"exitCode": 0, "result": {"phase": "planned", "shape": shape}},
        "j3-start": {"exitCode": 0, "result": {"session": {
            "case": "controlled-active", "year": 2026, "id": "default", "process": {"pid": 42}, "shape": shape,
        }}},
        "j3-dialogs": {"exitCode": 0, "result": {"id": "default", "pid": 42, "windows": []}},
        "j3-boot-log": {"exitCode": 0, "result": {"id": "default", "tail": BOOT_LOG_LIMIT, "events": ["Bridge ready"]}},
    }


if __name__ == "__main__":
    journey(check, fixture(), native, configure)
