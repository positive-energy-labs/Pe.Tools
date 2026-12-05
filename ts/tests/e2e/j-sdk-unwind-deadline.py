"""Drive a short SDK deadline through Pea, then open another copy on the same host."""

from sdk_unwind_support import OwnedDrive, envelope, journey, matching_docs, pea_reply, pea_result, require


# Allow process startup and transport overhead while enforcing a short caller-visible bound.
CLIENT_GRACE_MS = 5000


def reply_budget(deadline_ms):
    require(type(deadline_ms) is int and 1 <= deadline_ms <= 1000, "Use a deadline from 1 to 1000 ms")
    return deadline_ms + CLIENT_GRACE_MS


def check(observe):
    paths = observe("j5-models")
    timing = observe("j5-expired-elapsed")
    sent = observe("j5-expired-request")
    budget = reply_budget(paths["deadlineMs"])
    require(sent["deadline"] == f"{paths['deadlineMs']}ms", "Measured call used the wrong deadline")
    require(timing["watchdogExpired"] is False and 0 <= timing["elapsedMs"] <= budget,
            f"Pea did not return its timed-out answer within {budget} ms")
    reply = observe("j5-expired")
    receipt = reply["result"]["receipt"]
    require(reply["kind"] == "executed" and receipt["key"] == "instances.open"
            and receipt["caller"]["kind"] == "human" and receipt["state"] == "failed"
            and receipt["status"] == 504 and receipt.get("notDispatched") is True,
            "The Host did not settle the timed-out open before dispatch")
    sdk = receipt["evidence"]["result"]
    step = receipt["steps"][-1]
    require(sdk["contract"]["sdkVersion"] == "0.1.0-beta.236" and sdk["exitCode"] == 1
            and sdk["result"]["state"] == "timed-out" and sdk["result"]["requestId"] == step["id"]
            and sdk["effect"] == {"state": "not-sent", "name": "doc.open"},
            "Pea did not preserve the pinned SDK's timed-out and not-sent evidence")
    expired = observe("j5-after-expiry")
    require(not matching_docs(expired, paths["timed"]), "The timed-out file appeared in Revit")
    recovered = pea_result(observe("j5-recovery-open"), "instances.open", caller="human")
    require(recovered["state"] == "ok", "The Host did not recover after the timeout")
    after_recovery = observe("j5-after-recovery")
    opened, = matching_docs(after_recovery, paths["recovery"])
    require(opened["openId"] == recovered["document"]["openId"]
            and not matching_docs(after_recovery, paths["timed"]),
            "The SDK did not find the recovery opening alone")
    require(all(expired["resolved"][key] == after_recovery["resolved"][key]
                for key in ("pid", "processStartUtc")),
            "Independent readbacks must use the same Revit process")
    before = observe("j5-host-before")
    after = observe("j5-host-after")
    require(before["lane"] == after["lane"] == "dev" and before["runtimeIdentity"]
            and all(before[key] == after[key] for key in ("processId", "runtimeIdentity", "sourceRoot")),
            "Public health shows that recovery restarted or switched hosts")


def native(args, verify):
    budget = reply_budget(args.deadline_ms)
    drive = OwnedDrive(args.run, "j5", quarantine=True)
    timed = drive.stage_model(args.model, "j5-timed-copy.rvt")
    recovery = drive.stage_model(args.model, "j5-recovery-copy.rvt")
    drive.save("j5-models", {"timed": timed, "recovery": recovery, "deadlineMs": args.deadline_ms})
    drive.save("j5-host-before", drive.health())
    drive.open("j5-expired", timed, watchdog_ms=budget, deadline=f"{args.deadline_ms}ms")
    drive.sdk("j5-after-expiry", "doc", "list")
    drive.open("j5-recovery-open", recovery)
    drive.sdk("j5-after-recovery", "doc", "list")
    drive.save("j5-host-after", drive.health())
    drive.verify(verify)


def configure(parser):
    parser.add_argument("--run", help="Acceptance run")
    parser.add_argument("--model", default="A.rvt", help="Seed copy in the acceptance run")
    parser.add_argument("--deadline-ms", type=int, default=1, help="SDK operation deadline in milliseconds")


if __name__ == "__main__":
    timed_path, recovered_path = "timed.rvt", "recovered.rvt"
    host = {"lane": "dev", "processId": 42, "runtimeIdentity": "fixture", "sourceRoot": "checkout"}
    request_id = "fixture-sdk-request"
    expired = pea_reply("instances.open", "timed-out", "not-sent")
    receipt = expired["result"]["receipt"]
    receipt.update(caller={"kind": "human"}, status=504, notDispatched=True, steps=[{"id": request_id}])
    receipt["evidence"]["result"] = {
        "contract": {"sdkVersion": "0.1.0-beta.236"},
        "exitCode": 1,
        "result": {"state": "timed-out", "requestId": request_id},
        "effect": {"state": "not-sent", "name": "doc.open"},
    }
    opened = {"path": recovered_path, "openId": "fixture-opening"}
    recovery = pea_reply("instances.open", "ok", "effect-observed")
    recovery["result"]["receipt"]["caller"] = {"kind": "human"}
    recovery["result"]["receipt"]["result"]["document"] = {"state": "ok", "document": opened}
    process = {"pid": 74, "processStartUtc": "fixture-start"}
    journey(check, {
        "j5-models": {"timed": timed_path, "recovery": recovered_path, "deadlineMs": 1},
        "j5-expired-elapsed": {"elapsedMs": 120, "watchdogExpired": False},
        "j5-expired-request": {"deadline": "1ms"},
        "j5-expired": expired,
        "j5-after-expiry": {**envelope([]), "resolved": process},
        "j5-recovery-open": recovery,
        "j5-after-recovery": {**envelope([opened]), "resolved": process},
        "j5-host-before": host,
        "j5-host-after": dict(host),
    }, native, configure)
