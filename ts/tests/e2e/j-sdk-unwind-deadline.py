"""Drive a short SDK deadline through Pea, then open another copy on the same host."""

from sdk_unwind_support import OwnedDrive, effect, envelope, journey, matching_docs, pea_reply, pea_result, require


def check(observe):
    paths = observe("j5-models")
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
    require(observe("j5-same-host"), "Recovery restarted or switched hosts")


def native(args, verify):
    drive = OwnedDrive(args.run, "j5")
    timed = drive.stage_model(args.model, "j5-timed-copy.rvt")
    recovery = drive.stage_model(args.model, "j5-recovery-copy.rvt")
    drive.save("j5-models", {"timed": timed, "recovery": recovery})
    # W1 and W3 will settle the public field and encoding for a duration.
    drive.open("j5-expired", timed, deadline=args.deadline)
    drive.sdk("j5-after-expiry", "doc", "list")
    drive.open("j5-recovery-open", recovery)
    drive.sdk("j5-after-recovery", "doc", "list")
    service = drive.accept.service(drive.state) or {}
    drive.save("j5-same-host", all(service.get(key) == drive.host[key] for key in ("pid", "port")))
    drive.verify(verify)


def configure(parser):
    parser.add_argument("--run", help="Acceptance run")
    parser.add_argument("--model", default="A.rvt", help="Seed copy in the acceptance run")
    parser.add_argument("--deadline", default="1ms", help="SDK operation deadline")


if __name__ == "__main__":
    timed_path, recovered_path = "timed.rvt", "recovered.rvt"
    journey(check, {
        "j5-models": {"timed": timed_path, "recovery": recovered_path},
        "j5-expired": pea_reply("instances.open", "timed-out", "not-sent"),
        "j5-after-expiry": envelope([]),
        "j5-recovery-open": pea_reply("instances.open", "ok", "effect-observed"),
        "j5-after-recovery": envelope([{"path": recovered_path}]),
        "j5-same-host": True,
    }, native, configure)
