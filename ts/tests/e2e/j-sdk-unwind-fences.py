"""Pea opens a disposable Revit document and closes it with stale and live fences."""

import json
import os
import subprocess
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from sdk_unwind_support import CHECKOUT, OwnedDrive, envelope, journey, matching_docs, require

NAME = "j1-revit-copy.rvt"


def pea_receipt(receipt, key, thread):
    caller = receipt["caller"]
    require(receipt["key"] == key and caller["kind"] == "pea" and caller["thread"] == thread
            and (caller.get("run") or {}).get("turn"),
            "The action receipt must come from the named Workbench thread's normal Pea run")
    return receipt


def require_stale_refusal(receipt, thread):
    pea_receipt(receipt, "instances.close", thread)
    require(receipt["state"] == "failed" and receipt.get("notDispatched") is True
            and (receipt.get("refusal") or {}).get("code") == "stale-fence",
            "Close did not return the public not-dispatched stale-fence refusal")


def provider_action(drive, thread, label, key, arguments):
    drive.health()
    action_id = str(uuid4())
    prompt = {"key": f"op:{key}", "actionId": action_id, "input": arguments}
    drive.save(f"{label}-tool-input", prompt)
    print(f"In Workbench thread {thread}, have Pea discover {key} with pe_find and make exactly"
          f" this pe_do call. Wait for its result.\n{json.dumps(prompt, ensure_ascii=False)}", flush=True)
    input("Press Enter after the actual Pea tool reply is visible. ")
    query = {"query": {"id": action_id, "wait": "10000"}}
    drive.save(f"{label}-owner-query", query)
    argv = ["node", "--import", "jiti/register", "apps/pea/src/main.ts", "host", "call", "--json",
            "--host", f"http://127.0.0.1:{drive.host['port']}",
            "--key", "http:actions.read", "--request-file", str(drive.ev / f"{label}-owner-query.json")]
    env = drive.accept.env(drive.state)
    env["PE_LANE"] = "dev"
    for marker in ("PE_CONTEXT", "PE_AGENT_SHELL", "PE_T3_SIDECAR_SECRET", "PE_TOOLS_HOST_BASE_URL"):
        env.pop(marker, None)
    reply = subprocess.run(argv, cwd=CHECKOUT / "ts", env=env, capture_output=True, timeout=30)
    (drive.ev / f"{label}-owner-readback.json").write_bytes(reply.stdout)
    (drive.ev / f"{label}-owner-readback.stderr").write_bytes(reply.stderr)
    require(reply.returncode == 0, f"The owner-terminal receipt read failed for {action_id}")
    receipt, = json.loads(reply.stdout)
    require(receipt["id"] == action_id and receipt["input"] == arguments,
            "The retained receipt does not identify the exact requested action")
    return drive.save(label, pea_receipt(receipt, key, thread))

def check(observe):
    witness = observe("j1-subscription")
    path = observe("j1-model")
    thread = observe("j1-pea-thread")
    opened = pea_receipt(observe("j1-open"), "instances.open", thread)
    require(opened["state"] == "succeeded", "Pea open did not succeed")
    before = observe("j1-previous")
    previous, = matching_docs(before, path)
    current, = matching_docs(observe("j1-live"), path)
    require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
            "The fences must come from different lifetimes of the same document")
    require_stale_refusal(observe("j1-stale-close"), thread)
    still_open, = matching_docs(observe("j1-after-refusal"), path)
    require(still_open["fence"] == current["fence"], "The stale close changed the live document")
    closed = pea_receipt(observe("j1-live-close"), "instances.close", thread)
    require(closed["state"] == "succeeded", "Live close did not succeed")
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
    reopened_action = pea_receipt(observe("j1-reconnect-open"), "instances.open", thread)
    require(reopened_action["state"] == "succeeded", "Pea could not open the model after reconnect")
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
    require(args.thread, "Name the isolated Workbench thread whose normal Pea will run the actions")
    drive = OwnedDrive(args.run, "j1", quarantine=True)
    drive.save("j1-pea-thread", args.thread)
    require(args.control != args.model, "Use two different disposable non-workshared models")
    control_path, = (row["copy"] for row in drive.state["modelCopies"]
                     if Path(row["copy"]).name == args.control)
    drive.save("j1-control-model", control_path)
    path = drive.stage_model(args.model, NAME)
    drive.save("j1-model", path)
    open_input = {"source": path, "links": "allow", "into": {"session": {"id": drive.session}}}
    process = {key: drive.process[key] for key in ("pid", "processStartUtc", "executable")}

    def ask_open(label):
        receipt = provider_action(drive, args.thread, label, "instances.open", open_input)
        require(receipt["state"] == "succeeded", f"Pea open failed. See {label}.json.")
        return receipt

    def ask_close(label, row):
        return provider_action(drive, args.thread, label, "instances.close", {
            "session": {"selection": {"id": drive.session}, "process": process},
            "document": {"key": row["key"], "fence": row["fence"]}, "unsaved": "keep",
        })

    def activate_control(label):
        focus = drive.sdk(label, "doc", "open", control_path, "--window", "windowed", "--links", "allow")
        require(focus["exitCode"] == 0, "Could not activate the owned control model")

    ask_open("j1-initial-open")
    activate_control("j1-focus-control")
    before = drive.sdk("j1-previous", "doc", "list")
    control, = matching_docs(before, control_path)
    previous, = matching_docs(before, path)
    require(control["isActive"] and not previous["isActive"], "Keep only the control model active")
    with browser_witness(drive, previous, control) as step:
        step("before")
        step("arm-present")
        require(ask_close("j1-initial-close", previous)["state"] == "succeeded", "Pea setup close did not succeed")
        step("between")
        require(not matching_docs(drive.sdk("j1-between", "doc", "list"), path), "Setup close failed")
        step("arm-absent")
        ask_open("j1-open")
        step("after-open")
        current, = matching_docs(drive.sdk("j1-live", "doc", "list"), path)
        require(previous["key"] == current["key"] and previous["fence"] != current["fence"],
                "No real stale fence was produced")
        activate_control("j1-focus-control-after-reopen")
        step("arm-present")
        require_stale_refusal(ask_close("j1-stale-close", previous), args.thread)
        still_open, = matching_docs(drive.sdk("j1-after-refusal", "doc", "list"), path)
        require(still_open["fence"] == current["fence"], "Stale close changed the live target")
        step("after-refusal")
        step("arm-present")
        require(ask_close("j1-live-close", current)["state"] == "succeeded", "Pea live close did not succeed")
        step("after-close")
        drive.sdk("j1-after-close", "doc", "list")
        step("reconnect")
        step("arm-absent")
        ask_open("j1-reconnect-open")
        step("after-reconnect-open")
        drive.sdk("j1-after-reconnect-open", "doc", "list")
    drive.verify(verify)


def configure(parser):
    parser.add_argument("--run", help="Acceptance run with --web and an owned headless browser")
    parser.add_argument("--thread", help="Exact thread id of the isolated provider-backed Workbench")
    parser.add_argument("--model", default="A.rvt", help="Seed copy in the background acceptance run")
    parser.add_argument("--control", default="B.rvt", help="Separate acceptance copy kept active throughout")


if __name__ == "__main__":
    before = {"path": NAME, "key": "fixture-document", "fence": {"openId": "previous"}}
    after = {**before, "fence": {"openId": "current"}}
    reconnected = {**before, "fence": {"openId": "reconnected"}}
    control = {"path": "B.rvt", "key": "control-document", "fence": {"openId": "control"}, "isActive": True}
    thread = "fixture-thread"
    caller = {"kind": "pea", "thread": thread, "run": {"thread": thread, "turn": "fixture-turn"}}
    opened = {"key": "instances.open", "state": "succeeded", "caller": caller}
    closed = {"key": "instances.close", "state": "succeeded", "caller": caller}
    stale = {**closed, "state": "failed", "notDispatched": True,
             "refusal": {"kind": "domain", "code": "stale-fence"}}
    journey(check, {
        "j1-model": NAME,
        "j1-pea-thread": thread,
        "j1-control-model": control["path"],
        "j1-open": opened,
        "j1-previous": envelope([before, control]),
        "j1-live": envelope([after]),
        "j1-stale-close": stale,
        "j1-after-refusal": envelope([after]),
        "j1-live-close": closed,
        "j1-after-close": envelope([control]),
        "j1-reconnect-open": opened,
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
