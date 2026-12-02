"""Drive a short SDK deadline through Pea, then open another copy on the same host."""

from sdk_unwind_support import OwnedDrive, effect, envelope, journey, matching_docs, pea_reply, pea_result, require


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
    timed_out = pea_result(observe("j5-expired"), "instances.open")
    require(timed_out["state"] == "timed-out", "Pea did not receive the SDK's timed-out answer")
    kind = effect(timed_out)
    after_timeout = matching_docs(observe("j5-after-expiry"), paths["timed"])
    if kind == "not-sent":
        require(not after_timeout, "An expired open marked not-sent appeared in Revit")
    if kind == "effect-observed":
        require(len(after_timeout) == 1, "The observed open effect is absent in Revit")
    recovered = pea_result(observe("j5-recovery-open"), "instances.open")
    require(recovered["state"] == "ok", "Pea did not recover after the timeout")
    effect(recovered, "effect-observed")
    require(len(matching_docs(observe("j5-after-recovery"), paths["recovery"])) == 1,
            "Revit did not open the recovery document")
    before = observe("j5-host-before")
    after = observe("j5-host-after")
    require(before["lane"] == after["lane"] == "dev" and before["runtimeIdentity"]
            and all(before[key] == after[key] for key in ("processId", "runtimeIdentity", "sourceRoot")),
            "Public health shows that recovery restarted or switched hosts")


def native(args, verify):
    budget = reply_budget(args.deadline_ms)
    drive = OwnedDrive(args.run, "j5")
    timed = drive.stage_model(args.model, "j5-timed-copy.rvt")
    recovery = drive.stage_model(args.model, "j5-recovery-copy.rvt")
    drive.save("j5-models", {"timed": timed, "recovery": recovery, "deadlineMs": args.deadline_ms})
    drive.save("j5-host-before", drive.health())
    # W1 and W3 will settle the public field and encoding for a duration.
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
    journey(check, {
        "j5-models": {"timed": timed_path, "recovery": recovered_path, "deadlineMs": 1},
        "j5-expired-elapsed": {"elapsedMs": 120, "watchdogExpired": False},
        "j5-expired-request": {"deadline": "1ms"},
        "j5-expired": pea_reply("instances.open", "timed-out", "not-sent"),
        "j5-after-expiry": envelope([]),
        "j5-recovery-open": pea_reply("instances.open", "ok", "effect-observed"),
        "j5-after-recovery": envelope([{"path": recovered_path}]),
        "j5-host-before": host,
        "j5-host-after": dict(host),
    }, native, configure)
