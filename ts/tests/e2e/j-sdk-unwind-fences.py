"""Pea opens a disposable Revit document and closes it with stale and live fences."""

import os
import subprocess
from contextlib import contextmanager
from pathlib import Path

from sdk_unwind_support import CHECKOUT, OwnedDrive, envelope, journey, matching_docs, pea_reply, pea_result, require

NAME = "j1-revit-copy.rvt"


def require_stale_refusal(reply):
    receipt = reply["result"]["receipt"]
    require(reply["kind"] == "executed" and receipt["key"] == "instances.close"
            and receipt["caller"]["kind"] == "pea" and receipt["state"] == "failed"
            and receipt.get("notDispatched") is True and (receipt.get("refusal") or {}).get("code") == "stale-fence",
            "Close did not return the public not-dispatched stale-fence refusal")


def check(observe):
    witness = observe("j1-subscription")
    path = observe("j1-model")
    opened = pea_result(observe("j1-open"), "instances.open", caller="pea")
    require(opened["state"] == "ok", "Pea open did not succeed")
    before = observe("j1-previous")
    previous, = matching_docs(before, path)
    current, = matching_docs(observe("j1-live"), path)
    require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
            "The fences must come from different lifetimes of the same document")
    require_stale_refusal(observe("j1-stale-close"))
    still_open, = matching_docs(observe("j1-after-refusal"), path)
    require(still_open["fence"] == current["fence"], "The stale close changed the live document")
    closed = pea_result(observe("j1-live-close"), "instances.close", caller="pea")
    require(closed["state"] == "ok", "Live close did not succeed")
    after = observe("j1-after-close")
    require(not matching_docs(after, path), "Document still open in Revit")
    require(witness["document"] == current["key"], "The browser saw a different document")
    require(witness["openedFences"] == [previous["fence"], None, current["fence"], current["fence"], None],
            "The shell stream moved a different document lifetime")
    control_path = observe("j1-control-model")
    control, = matching_docs(before, control_path)
    after_control, = matching_docs(after, control_path)
    require(control["isActive"] and after_control["isActive"] and after_control["fence"] == control["fence"]
            and witness["control"] == control["key"] and witness["controlFence"] == control["fence"],
            "The same control opening must stay active through the close")
    require(witness["visible"] == [True, False, True, True, False],
            "The browser did not show the open, retain the document on refusal, and show the close")
    require(witness["subscriptions"] == 1 and witness["inventoryChanges"] == [False, True, False]
            and witness["rosterReadsAfterBaseline"] == 0 and witness["explicitDocumentReads"] == 0
            and witness["reloadsAfterBaseline"] == 0,
            "The browser did not show the close on the existing subscription")
    reconnected = observe("j1-reconnect")
    reopened, = matching_docs(observe("j1-after-reconnect-open"), path)
    reopened_action = pea_result(observe("j1-reconnect-open"), "instances.open", caller="pea")
    require(reopened_action["state"] == "ok", "Pea could not open the model after reconnect")
    require(reconnected["firstTransfer"] == "full" and reconnected["controlFence"] == control["fence"]
            and reconnected["openedFence"] == reopened["fence"]
            and reopened["fence"]["openId"] not in (previous["fence"]["openId"], current["fence"]["openId"])
            and reconnected["subscriptions"] == 2 and reconnected["explicitDocumentReads"] == 0
            and reconnected["rosterReadsAfterReconnect"] == 0
            and reconnected["reloadsAfterBaseline"] == 0,
            "The original page did not receive a fresh full cut and then the new opening without a poll")



@contextmanager
def browser_witness(drive, target, control):
    port = os.environ.get("CDP_PORT", "")
    require(port.isdecimal() and os.environ.get("CDP_TARGET"), "Name the owned CDP port and exact page")
    _, ports = drive.accept.browser_targets(drive.state)
    drive.accept.refuse_owner(drive.state, port=int(port))
    require(int(port) in ports and isinstance(drive.state["web"], str),
            "Start a headless browser through this run's isolated acceptance environment")
    require(target["title"] not in control["title"] and control["title"] not in target["title"],
            "Use copies with distinct titles in the picker")
    argv = ["node", "--import", "jiti/register", "tests/e2e/sdk-unwind-web.ts",
            drive.state["web"], "/rooms", target["key"], target["title"],
            control["key"], control["title"], str(drive.ev)]
    with (drive.ev / "j1-browser.stderr").open("wb") as errors:
        with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors,
                              encoding="utf8", cwd=CHECKOUT / "ts") as browser:
            try:
                def step(value):
                    browser.stdin.write(value + "\n")
                    browser.stdin.flush()
                    require(browser.stdout.readline().strip() == value,
                            f"Browser witness could not observe {value}; see j1-browser.stderr")

                yield step
            finally:
                browser.stdin.close()
                try:
                    browser.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    browser.kill()  # This child observes only; acceptance owns Chrome.
                    browser.wait()


def native(args, verify):
    drive = OwnedDrive(args.run, "j1", pea=True, quarantine=True)
    require(args.control != args.model, "Use two different disposable non-workshared models")
    control_path, = (row["copy"] for row in drive.state["modelCopies"]
                     if Path(row["copy"]).name == args.control)
    drive.save("j1-control-model", control_path)
    path = drive.stage_model(args.model, NAME)
    drive.save("j1-model", path)
    drive.open("j1-initial-open", path)
    focus = drive.sdk("j1-focus-control", "doc", "open", control_path, "--window", "windowed", "--links", "allow")
    require(focus["exitCode"] == 0, "Could not activate the owned control model")
    before = drive.sdk("j1-previous", "doc", "list")
    control, = matching_docs(before, control_path)
    previous, = matching_docs(before, path)
    require(control["isActive"] and not previous["isActive"], "Keep only the control model active")
    with browser_witness(drive, previous, control) as step:
        step("before")
        step("arm-present")
        initial_close = pea_result(drive.close("j1-initial-close", previous), "instances.close", caller="pea")
        require(initial_close["state"] == "ok", "Pea setup close did not succeed")
        step("between")
        require(not matching_docs(drive.sdk("j1-between", "doc", "list"), path), "Setup close failed")
        step("arm-absent")
        drive.open("j1-open", path)
        step("after-open")
        current, = matching_docs(drive.sdk("j1-live", "doc", "list"), path)
        require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
                "No real stale fence was produced")
        step("arm-present")
        require_stale_refusal(drive.close("j1-stale-close", previous))
        still_open, = matching_docs(drive.sdk("j1-after-refusal", "doc", "list"), path)
        require(still_open["fence"] == current["fence"], "Stale close changed the live target")
        step("after-refusal")
        step("arm-present")
        drive.close("j1-live-close", current)
        step("after-close")
        drive.sdk("j1-after-close", "doc", "list")
        step("reconnect")
        step("arm-absent")
        drive.open("j1-reconnect-open", path)
        step("after-reconnect-open")
        drive.sdk("j1-after-reconnect-open", "doc", "list")
    drive.verify(verify)


def configure(parser):
    parser.add_argument("--run", help="Acceptance run with --web and an owned headless browser")
    parser.add_argument("--model", default="A.rvt", help="Seed copy in the background acceptance run")
    parser.add_argument("--control", default="B.rvt", help="Separate acceptance copy kept active throughout")


if __name__ == "__main__":
    before = {"path": NAME, "key": "fixture-document", "fence": {"openId": "previous"}}
    after = {**before, "fence": {"openId": "current"}}
    reconnected = {**before, "fence": {"openId": "reconnected"}}
    control = {"path": "B.rvt", "key": "control-document", "fence": {"openId": "control"}, "isActive": True}
    stale = pea_reply("instances.close", "refused", "not-sent")
    stale["result"]["receipt"]["notDispatched"] = True
    stale["result"]["receipt"]["refusal"] = {"kind": "domain", "code": "stale-fence", "message": "The open fence changed"}
    journey(check, {
        "j1-model": NAME,
        "j1-control-model": control["path"],
        "j1-open": pea_reply("instances.open", "ok", "effect-observed"),
        "j1-previous": envelope([before, control]),
        "j1-live": envelope([after]),
        "j1-stale-close": stale,
        "j1-after-refusal": envelope([after]),
        "j1-live-close": pea_reply("instances.close", "ok", "effect-observed"),
        "j1-after-close": envelope([control]),
        "j1-reconnect-open": pea_reply("instances.open", "ok", "effect-observed"),
        "j1-after-reconnect-open": envelope([reconnected, control]),
        "j1-reconnect": {"firstTransfer": "full", "controlFence": control["fence"],
                         "openedFence": reconnected["fence"], "subscriptions": 2,
                         "explicitDocumentReads": 0, "reloadsAfterBaseline": 0, "rosterReadsAfterReconnect": 0},
        "j1-subscription": {
            "document": after["key"], "visible": [True, False, True, True, False], "subscriptions": 1,
            "inventoryChanges": [False, True, False], "rosterReadsAfterBaseline": 0, "reloadsAfterBaseline": 0,
            "openedFences": [before["fence"], None, after["fence"], after["fence"], None],
            "control": control["key"], "controlFence": control["fence"], "explicitDocumentReads": 0,
        },
    }, native, configure)
