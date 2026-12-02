"""Check that scoped default quarantine prevents the Revit 2026 unsigned add-in prompt."""

import json
import subprocess
from pathlib import Path, PureWindowsPath
from xml.etree import ElementTree

from sdk_unwind_support import acceptance_state, journey, load_acceptance, read_json, require

PROMPT = "Security - Unsigned Add-In"
BOOT_LOG_LIMIT = 20000


def validate_plan(plan):
    shape = plan.get("result", {}).get("shape", {})
    require(plan.get("exitCode") == 0 and plan["result"]["phase"] == "planned"
            and shape.get("quarantine") is True and shape.get("quarantineScope") == "process",
            "The SDK plan has not certified process-only default quarantine")
    # Wave 2 must expose the effective isolated add-in discovery directory before we can stage a fixture.
    root = shape.get("addinDiscoveryRoot")
    require(root and PureWindowsPath(root).name == "2026", "The plan must name Revit 2026's add-in discovery directory")
    return root


def stage_addin(manifest, root, home, hash_file):
    home = home.resolve(strict=True)
    root = root.resolve()
    require(root != home and root.is_relative_to(home), "Add-in discovery would write outside acceptance custody")
    require(manifest.suffix.casefold() == ".addin", "Supply a Revit .addin manifest")
    entries = ElementTree.parse(manifest).getroot().findall("AddIn")
    require(len(entries) == 1, "Use a manifest for exactly one unsigned fixture add-in")
    entry = entries[0]
    dll_name = (entry.findtext("Assembly") or "").strip()
    name = (entry.findtext("Name") or "").strip()
    require(name and PureWindowsPath(dll_name).name == dll_name and dll_name.casefold().endswith(".dll"),
            "Use a named fixture whose Assembly is one sibling DLL")
    assembly = manifest.with_name(dll_name)
    files = {"manifest": manifest, "assembly": assembly}
    evidence = {"discoveryRoot": str(root), "name": name}
    for role, source in files.items():
        require(source.is_file(), f"Missing fixture {role}: {source}")
        target = root / source.name
        require(target.resolve().parent == root and not target.is_symlink(), "Fixture destination leaves the discovery directory")
        evidence[f"{role}Path"] = str(target)
        evidence[f"{role}Sha256"] = hash_file(source)
    root.mkdir(parents=True, exist_ok=True)
    # A previous control boot may have staged these exact bytes. Never replace files in the discovery directory.
    for role in ("assembly", "manifest"):
        target = Path(evidence[f"{role}Path"])
        if not target.exists():
            with target.open("xb") as file:
                file.write(files[role].read_bytes())
        require(hash_file(target) == evidence[f"{role}Sha256"], f"Discovered {role} differs from the approved fixture")
    return evidence


def require_control_plan(plan, discovery_root):
    shape = plan.get("result", {}).get("shape", {})
    require(plan.get("exitCode") == 0 and plan["result"]["phase"] == "planned"
            and shape.get("quarantine") is False and shape.get("addinDiscoveryRoot")
            and PureWindowsPath(shape["addinDiscoveryRoot"]) == discovery_root,
            "Control must boot without quarantine from the same discovery directory")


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
    discovery_root = PureWindowsPath(validate_plan(observe("j3-plan")))
    fixture = observe("j3-fixture")
    require(PureWindowsPath(fixture["discoveryRoot"]) == discovery_root and all(
        PureWindowsPath(fixture[f"{role}Path"]).parent == discovery_root and fixture[f"{role}Sha256"]
        for role in ("manifest", "assembly")
    ), "Fixture was not staged in Revit's planned add-in discovery directory")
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


def native(args, verify):
    require(args.fixture_addin, "Supply the approved unsigned fixture .addin manifest")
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
    argv = ["session", "start", "--id", sid, "--year", "2026", "--background"]
    root = validate_plan(accept.sdk(args.run, "j3-plan", [*argv, "--plan"]))
    control_id = f"{sid}-control"
    # The Wave 2 opt-out and discovery fields must be confirmed by the two public plans before either boot.
    control_argv = ["session", "start", "--id", control_id, "--year", "2026", "--background", "--no-quarantine"]
    plan = accept.sdk(args.run, "j3-control-plan", [*control_argv, "--plan"])
    require_control_plan(plan, PureWindowsPath(root))
    staged = stage_addin(args.fixture_addin, Path(root), Path(state["home"]), accept.sha256_file)
    (ev / "j3-fixture.json").write_text(json.dumps(staged), encoding="utf8")
    accept.require_setup_admission("revit-drive", args.wait_admission)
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
    require(stage_addin(args.fixture_addin, Path(root), Path(state["home"]), accept.sha256_file) == staged,
            "The fixture changed between control and default boots")
    accept.require_setup_admission("revit-drive", args.wait_admission)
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
    parser.add_argument("--fixture-addin", type=Path, help="Approved .addin manifest with a sibling DLL")
    parser.add_argument("--wait-admission", type=float, default=15)


def fixture():
    root = "C:/isolated-profile/Autodesk/Revit/Addins/2026"
    addin = {"discoveryRoot": root, "name": "Fixture add-in", "manifestPath": root + "/Fixture.addin",
             "manifestSha256": "manifest", "assemblyPath": root + "/Fixture.dll", "assemblySha256": "assembly"}
    shape = {"quarantine": True, "quarantineScope": "process", "addinDiscoveryRoot": root}
    return {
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
