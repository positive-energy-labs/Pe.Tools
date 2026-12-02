"""Confirm that two checkout pins drive separate Revit sessions and negotiate with the seat worker."""

from pathlib import Path

from sdk_unwind_support import CHECKOUT, OwnedDrive, effect, envelope, journey, matching_docs, pea_reply, pea_result, read_json, require


def check(observe):
    first, second = observe("j2-first"), observe("j2-second")
    require(first["checkout"] != second["checkout"], "Both drives came from one checkout")
    require(first["pin"] != second["pin"], "The checkouts did not pin different SDK versions")
    require(first["session"] != second["session"] and first["pid"] != second["pid"],
            "The drives resolved to the same Revit session or process")
    require(first["hostPid"] != second["hostPid"], "The drives used the same host")
    for run, other in ((first, second), (second, first)):
        listed = run["list"]
        version, contract = listed["sdkVersion"], listed["contract"]
        require(version == run["pin"] and contract, "The SDK answer did not identify the checkout pin and contract")
        require(len(matching_docs(listed, run["model"])) == 1, "Own model is missing")
        require(not matching_docs(listed, other["model"]), "The other checkout's model leaked")
        effect(pea_result(run["open"], "instances.open"), "effect-observed")
        seat = run["seat"]
        require(seat["requested"] == {"sdkVersion": version, "contract": contract},
                "The seat handshake is for another SDK client")
        require(seat["contract"] and seat["sdkVersion"], "The seat reply did not name the answering contract")
        if seat["state"] == "refused":
            require(seat["code"] == "seat.version-mismatch", "Seat worker did not name a version mismatch")
        else:
            require(seat["state"] == "ready", "Seat worker did not answer or return a named refusal")
    require(any(run["seat"]["state"] == "ready" for run in (first, second)),
            "At least one pin must get a compatible seat worker response")


def native(args, verify):
    require(args.seat_response, "Supply this checkout's public seat handshake reply")
    seat = read_json(args.seat_response)
    drive = OwnedDrive(args.run, "j2")
    version = read_json(CHECKOUT / ".config" / "dotnet-tools.json")["tools"]["pe.revit.cli"]["version"]
    path = drive.stage_model(args.model, "j2-pin-copy.rvt")
    opened = drive.open("j2-open", path)
    listed = drive.sdk("j2-list", "doc", "list")
    own_key = f"j2-{args.side}"
    observation = drive.save(own_key, {
        "checkout": str(CHECKOUT), "commit": drive.state["commit"], "pin": version,
        "session": drive.session, "pid": drive.process["pid"], "hostPid": drive.host["pid"],
        "model": path, "open": opened, "list": listed, "seat": seat,
    })
    if args.peer:
        peer_key = "j2-first" if args.side == "second" else "j2-second"
        verify({own_key: observation, peer_key: read_json(args.peer)}.__getitem__)
        print("OBSERVED: both checkout observations passed. Verify overlapping session custody before stamping.")
    else:
        print("Captured one side. Keep both sessions active during the comparison.")


def configure(parser):
    parser.add_argument("--run", help="Acceptance run in this checkout")
    parser.add_argument("--model", default="A.rvt")
    parser.add_argument("--side", choices=("first", "second"), default="first")
    parser.add_argument("--seat-response", type=Path, help="This checkout's public seat handshake reply")
    parser.add_argument("--peer", type=Path, help="The other checkout's saved J2 observation")


def fixture(side, pid, state):
    model = f"{side}/copy.rvt"
    version, contract = f"1.0.0-beta.{pid}", f"contract-{pid}"
    return {
        "checkout": side, "pin": version, "pid": pid, "hostPid": pid + 100, "session": f"acc-{side}",
        "model": model, "open": pea_reply("instances.open", "ok", "effect-observed"),
        "list": {**envelope([{"path": model}]), "sdkVersion": version, "contract": contract},
        "seat": {"requested": {"sdkVersion": version, "contract": contract}, "state": state,
                 "code": "seat.version-mismatch", "sdkVersion": "1.0.0-beta.42", "contract": "contract-42"},
    }


if __name__ == "__main__":
    journey(check, {"j2-first": fixture("first", 41, "refused"), "j2-second": fixture("second", 42, "ready")},
            native, configure)
