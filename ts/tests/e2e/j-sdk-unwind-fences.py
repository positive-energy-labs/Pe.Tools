"""Pea opens a disposable Revit document and closes it with stale and live fences."""

import os
import subprocess
from contextlib import contextmanager

from sdk_unwind_support import CHECKOUT, OwnedDrive, effect, envelope, journey, matching_docs, pea_reply, pea_result, require

NAME = "j1-revit-copy.rvt"


def require_stale_refusal(reply):
    result = pea_result(reply, "instances.close", caller="pea")
    receipt = reply["result"]["receipt"]
    require(result["state"] == "refused" and (receipt.get("refusal") or {}).get("code") == "stale-fence",
            "Close did not return the public stale-fence refusal")
    effect(result, "not-sent")


def check(observe):
    witness = observe("j1-subscription")
    path = observe("j1-model")
    opened = pea_result(observe("j1-open"), "instances.open", caller="pea")
    require(opened["state"] == "ok", "Pea open did not succeed")
    effect(opened, "effect-observed")
    previous, = matching_docs(observe("j1-previous"), path)
    current, = matching_docs(observe("j1-live"), path)
    require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
            "The fences must come from different lifetimes of the same document")
    require_stale_refusal(observe("j1-stale-close"))
    still_open, = matching_docs(observe("j1-after-refusal"), path)
    require(still_open["fence"] == current["fence"], "The stale close changed the live document")
    closed = pea_result(observe("j1-live-close"), "instances.close", caller="pea")
    require(closed["state"] == "ok", "Live close did not succeed")
    effect(closed, "effect-observed")
    require(not matching_docs(observe("j1-after-close"), path), "Document still open in Revit")
    require(witness["document"] == current["key"], "The browser saw a different document")
    require(witness["visible"] == [True, False, True, True, False],
            "The browser did not show the open, retain the document on refusal, and show the close")
    require(witness["subscriptions"] == 1 and witness["inventoryChanges"] == [False, True, False]
            and witness["rosterReadsAfterBaseline"] == 0 and witness["reloadsAfterBaseline"] == 0,
            "The browser did not show the close on the existing subscription")


@contextmanager
def browser_witness(drive, key):
    port = os.environ.get("CDP_PORT", "")
    require(port.isdecimal() and os.environ.get("CDP_TARGET"), "Name the owned CDP port and exact page")
    _, ports = drive.accept.browser_targets(drive.state)
    drive.accept.refuse_owner(drive.state, port=int(port))
    require(int(port) in ports and isinstance(drive.state["web"], str),
            "Start a headless browser through this run's isolated acceptance environment")
    argv = ["node", "--import", "jiti/register", "tests/e2e/sdk-unwind-web.ts",
            drive.state["web"], "/rooms", key, str(drive.ev)]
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
    drive = OwnedDrive(args.run, "j1", pea=True)
    path = drive.stage_model(args.model, NAME)
    drive.save("j1-model", path)
    drive.open("j1-initial-open", path)
    previous, = matching_docs(drive.sdk("j1-previous", "doc", "list"), path)
    with browser_witness(drive, previous["key"]) as step:
        step("before")
        step("arm-present")
        initial_close = pea_result(drive.close("j1-initial-close", previous), "instances.close", caller="pea")
        effect(initial_close, "effect-observed")
        require(not matching_docs(drive.sdk("j1-between", "doc", "list"), path), "Setup close failed")
        step("between")
        step("arm-absent")
        drive.open("j1-open", path)
        current, = matching_docs(drive.sdk("j1-live", "doc", "list"), path)
        require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
                "No real stale fence was produced")
        step("after-open")
        step("arm-present")
        require_stale_refusal(drive.close("j1-stale-close", previous))
        still_open, = matching_docs(drive.sdk("j1-after-refusal", "doc", "list"), path)
        require(still_open["fence"] == current["fence"], "Stale close changed the live target")
        step("after-refusal")
        step("arm-present")
        drive.close("j1-live-close", current)
        step("after-close")
    drive.sdk("j1-after-close", "doc", "list")
    drive.verify(verify)


def configure(parser):
    parser.add_argument("--run", help="Acceptance run with --web and an owned headless browser")
    parser.add_argument("--model", default="A.rvt", help="Seed copy in the acceptance run")


if __name__ == "__main__":
    before = {"path": NAME, "key": "fixture-document", "fence": {"openId": "previous"}}
    after = {**before, "fence": {"openId": "current"}}
    stale = pea_reply("instances.close", "refused", "not-sent")
    stale["result"]["receipt"]["refusal"] = {"kind": "domain", "code": "stale-fence", "message": "The open fence changed"}
    journey(check, {
        "j1-model": NAME,
        "j1-open": pea_reply("instances.open", "ok", "effect-observed"),
        "j1-previous": envelope([before]),
        "j1-live": envelope([after]),
        "j1-stale-close": stale,
        "j1-after-refusal": envelope([after]),
        "j1-live-close": pea_reply("instances.close", "ok", "effect-observed"),
        "j1-after-close": envelope([]),
        "j1-subscription": {
            "document": after["key"], "visible": [True, False, True, True, False], "subscriptions": 1,
            "inventoryChanges": [False, True, False], "rosterReadsAfterBaseline": 0, "reloadsAfterBaseline": 0,
        },
    }, native, configure)
