"""Confirm that two checkout pins drive separate Revit sessions and negotiate with the seat worker."""

import json
import subprocess
from datetime import datetime
from pathlib import Path

from sdk_unwind_support import CHECKOUT, OwnedDrive, effect, envelope, journey, matching_docs, pea_reply, pea_result, read_json, require


def process_snapshot(first, second):
    pids = [first["pid"], second["pid"]]
    require(all(type(pid) is int and pid > 0 for pid in pids) and pids[0] != pids[1],
            "Supply the two different Revit process IDs")
    script = (
        "$at = [DateTime]::UtcNow.ToString('o'); "
        f"$processes = @(Get-Process -Id {pids[0]},{pids[1]} -ErrorAction Stop | ForEach-Object {{ "
        "@{pid=$_.Id; name=$_.ProcessName; processStartUtc=$_.StartTime.ToUniversalTime().ToString('o')} }); "
        "ConvertTo-Json -Compress -InputObject @{ observedAtUtc=$at; processes=$processes }"
    )
    reply = subprocess.run(["powershell", "-NoProfile", "-Command", script],
                           capture_output=True, text=True, check=True, timeout=10)
    return json.loads(reply.stdout)


def require_overlap(snapshot, runs):
    at = datetime.fromisoformat(snapshot["observedAtUtc"])
    require(at.utcoffset() is not None and len(snapshot["processes"]) == 2,
            "Missing common observation of both Revit processes")
    identities = {}
    for process in snapshot["processes"]:
        started = datetime.fromisoformat(process["processStartUtc"])
        require(process["name"].casefold() == "revit" and started.utcoffset() is not None and started <= at,
                "Process observation does not establish overlapping Revit lifetimes")
        identities[process["pid"]] = started
    for run in runs:
        started = datetime.fromisoformat(run["processStartUtc"])
        require(identities.get(run["pid"]) == started, "Both original Revit incarnations were not alive together")
        resolved = run["list"]["resolved"]
        require(resolved["pid"] == run["pid"] and datetime.fromisoformat(resolved["processStartUtc"]) == started,
                "Document census came from a different Revit incarnation")


def check(observe):
    first, second = observe("j2-first"), observe("j2-second")
    require(first["checkout"] != second["checkout"], "Both drives came from one checkout")
    require(first["pin"] != second["pin"], "The checkouts did not pin different SDK versions")
    require(first["session"] != second["session"] and first["pid"] != second["pid"],
            "The drives resolved to the same Revit session or process")
    require(first["hostPid"] != second["hostPid"], "The drives used the same host")
    require_overlap(observe("j2-overlap"), (first, second))
    workers = []
    seat_phases = []
    for run, other in ((first, second), (second, first)):
        listed = run["list"]
        version, contract = listed["sdkVersion"], listed["contract"]
        require(version.split("+", 1)[0] == run["pin"] and contract,
                "The SDK answer did not identify the checkout pin and contract")
        require(len(matching_docs(listed, run["model"])) == 1, "Own model is missing")
        require(not matching_docs(listed, other["model"]), "The other checkout's model leaked")
        effect(pea_result(run["open"], "instances.open"), "effect-observed")
        seat = run["seat"]
        reply = seat["result"]
        require(reply["pid"] and reply["processStartUtc"] and reply["contractHash"] and reply["version"],
                "Seat status did not identify the worker")
        workers.append((reply["pid"], reply["processStartUtc"], reply["version"], reply["contractHash"]))
        phase = reply["phase"]
        seat_phases.append(phase)
        if phase == "version-mismatch":
            require(seat["exitCode"] != 0 and any(
                diagnostic["code"] == "seat.version-mismatch" for diagnostic in seat["diagnostics"]
            ), "Seat status did not return the named refusal")
            mismatch = reply["versionMismatch"]
            require(mismatch["client"]["sdkVersion"].split("+", 1)[0] == run["pin"]
                    and mismatch["client"]["contractHash"] == contract,
                    "Mismatch did not name the asking SDK")
            require(mismatch["worker"] == {"sdkVersion": reply["version"], "contractHash": reply["contractHash"]},
                    "Mismatch named a different worker")
        else:
            require(phase == "running" and seat["exitCode"] == 0,
                    "Seat status did not answer or return a named refusal")
            require(reply["version"].split("+", 1)[0] == run["pin"] and reply["contractHash"] == contract,
                    "The worker answered an incompatible client")
    require(workers[0] == workers[1], "The pins addressed different seat workers")
    require("running" in seat_phases, "At least one pin must get a compatible seat worker response")


def native(args, verify):
    drive = OwnedDrive(args.run, "j2")
    version = read_json(CHECKOUT / ".config" / "dotnet-tools.json")["tools"]["pe.revit.cli"]["version"]
    path = drive.stage_model(args.model, "j2-pin-copy.rvt")
    opened = drive.open("j2-open", path)
    listed = drive.sdk("j2-list", "doc", "list")
    seat = drive.accept.sdk(drive.run, "j2-seat-status", ["seat", "status"])
    own_key = f"j2-{args.side}"
    observation = drive.save(own_key, {
        "checkout": str(CHECKOUT), "commit": drive.state["commit"], "pin": version,
        "session": drive.session, "pid": drive.process["pid"], "processStartUtc": drive.process["processStartUtc"],
        "hostPid": drive.host["pid"],
        "model": path, "open": opened, "list": listed, "seat": seat,
    })
    if args.peer:
        peer_key = "j2-first" if args.side == "second" else "j2-second"
        peer = read_json(args.peer)
        overlap = drive.save("j2-overlap", process_snapshot(observation, peer))
        verify({own_key: observation, peer_key: peer, "j2-overlap": overlap}.__getitem__)
        print("OBSERVED: both checkout observations passed with overlapping Revit process lifetimes.")
    else:
        print("Captured one side. Keep both sessions active during the comparison.")


def configure(parser):
    parser.add_argument("--run", help="Acceptance run in this checkout")
    parser.add_argument("--model", default="A.rvt")
    parser.add_argument("--side", choices=("first", "second"), default="first")
    parser.add_argument("--peer", type=Path, help="The other checkout's saved J2 observation")


def fixture(side, pid, state):
    model = f"{side}/copy.rvt"
    version, contract = f"1.0.0-beta.{pid}", f"contract-{pid}"
    started = f"2026-12-02T20:00:{pid}Z"
    return {
        "checkout": side, "pin": version, "pid": pid, "processStartUtc": started,
        "hostPid": pid + 100, "session": f"acc-{side}",
        "model": model, "open": pea_reply("instances.open", "ok", "effect-observed"),
        "list": {**envelope([{"path": model}]), "sdkVersion": version, "contract": contract,
                 "resolved": {"pid": pid, "processStartUtc": started}},
        "seat": {
            "exitCode": 0 if state == "running" else 3,
            "diagnostics": [] if state == "running" else [{"code": "seat.version-mismatch"}],
            "result": {
                "phase": state, "pid": 505, "processStartUtc": "2026-12-02T20:00:00Z",
                "version": "1.0.0-beta.42", "contractHash": "contract-42",
                "versionMismatch": None if state == "running" else {
                    "client": {"sdkVersion": version, "contractHash": contract},
                    "worker": {"sdkVersion": "1.0.0-beta.42", "contractHash": "contract-42"},
                },
            },
        },
    }


if __name__ == "__main__":
    first, second = fixture("first", 41, "version-mismatch"), fixture("second", 42, "running")
    journey(check, {
        "j2-first": first, "j2-second": second,
        "j2-overlap": {"observedAtUtc": "2026-12-02T20:01:00Z", "processes": [
            {"name": "Revit", "pid": run["pid"], "processStartUtc": run["processStartUtc"]}
            for run in (first, second)
        ]},
    }, native, configure)
