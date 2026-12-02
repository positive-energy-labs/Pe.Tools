"""Verify the owner's installed update from public SDK and host replies."""

from datetime import datetime
from pathlib import PureWindowsPath

from sdk_unwind_support import journey, require


def measured_at(phase):
    duration = phase["durationMs"]
    require(phase["status"] == "measured" and type(duration) is int and duration >= 0,
            f"Missing measured {phase['phase']} timing")
    time = datetime.fromisoformat(phase["observedAtUtc"])
    require(time.utcoffset() is not None, "Timing lacks a UTC offset")
    return time


def installed_host(reply, root):
    require(reply["status"] == 200, "Installed host did not answer its health route")
    status = reply["body"]
    require(status["lane"] == "installed" and status["serviceName"] == "host"
            and PureWindowsPath(status["installedRoot"]) == root,
            "Health response is outside the planned installed host")
    return status["processId"]


def check(observe):
    plan_reply = observe("j4-plan")
    plan = plan_reply["result"]
    require(plan_reply["exitCode"] == 0 and plan["available"] and plan["latest"] != plan["current"],
            "The recorded plan does not offer an update")
    root = PureWindowsPath(plan["installedRoot"])
    planned = sorted(map(PureWindowsPath, plan["effects"]["reopen"]))
    require(root.is_absolute() and planned, "The plan needs an installed root and documents to reopen")

    applied = observe("j4-apply")["result"]
    update_reply = observe("j4-update")
    op = update_reply["result"]
    update = op["response"]["result"]
    require(update_reply["exitCode"] == 0 and op["state"] == update["state"] == "ok",
            "The recorded update did not finish successfully")
    require(update["planId"] == applied["planId"] == plan["planId"]
            and update["requestId"] == op["requestId"] == applied["requestId"],
            "The plan, apply, and terminal receipt refer to different updates")
    require(update["outcome"] == {"installation": "ok", "restoration": "ok", "successor": "ok"},
            "Installer, Revit restore, or successor health did not succeed")
    require(planned == sorted(map(PureWindowsPath, update["reopen"])),
            "The update receipt did not retain the planned reopen set")

    require(update["timingsStatus"] == "published",
            f"Update did not publish its timing report: {update['timingsStatus']}")
    timings = update["timings"]
    require(timings is not None and timings["successor"] is not None, "No complete timing report")
    phases = timings["phases"]
    installer, = [phase for phase in phases if phase["phase"] == "windows-installer"]
    measured_at(installer)
    health, = [phase for phase in phases if phase["phase"] == "host-start"]
    reopened = [measured_at(phase) for phase in phases if phase["phase"] == "document-reopen"]
    require(len(reopened) == len(planned), "Missing document reopen timings")
    require(measured_at(health) < max(reopened),
            "Successor health was not observed before the last document reopened")

    successor = timings["successor"]
    before = installed_host(observe("j4-host-before"), root)
    after = installed_host(observe("j4-host-after"), root)
    require(before != after and after == successor["pid"], "The observed host is not the timed successor")
    documents = []
    sessions = []
    for reply in observe("j4-reopened"):
        require(reply["exitCode"] == 0 and reply["result"]["state"] == "ok",
                "A successor document census failed")
        resolved = reply["resolved"]
        require(resolved["payload"] == "installed" and PureWindowsPath(resolved["installedRoot"]) == root,
                "The successor document census came from another installation")
        sessions.append(resolved["id"])
        documents.extend(PureWindowsPath(document["path"]) for document in reply["result"]["documents"])
    require(sorted(sessions) == sorted(successor["revitSessions"]), "Missing successor Revit session census")
    require(sorted(documents) == planned, "The planned document set did not reopen")


def owner_only(_args, _verify):
    raise SystemExit("J4 requires the owner-approved installed drive. Verify its observations with --evidence.")


def fixture():
    root, document = "C:/fixture-installed", "C:/disposable/A.rvt"
    plan_id, request = "fixture-plan", "fixture-request"
    identity = {"planId": plan_id, "requestId": request}
    host = {"lane": "installed", "serviceName": "host", "installedRoot": root}
    session = "installed-25"
    terminal = {
        **identity, "state": "ok", "reopen": [document],
        "outcome": {"installation": "ok", "restoration": "ok", "successor": "ok"},
        "timingsStatus": "published",
        "timings": {
            "phases": [
                {"phase": name, "status": "measured", "durationMs": 100,
                 "observedAtUtc": f"2026-12-02T20:00:0{second}Z"}
                for name, second in [("windows-installer", 1), ("host-start", 2), ("document-reopen", 3)]
            ],
            "installerActions": [], "successor": {"pid": 22, "revitSessions": [session]},
        },
    }
    return {
        "j4-plan": {"exitCode": 0, "result": {
            "planId": plan_id, "available": True, "current": "0.7.1", "latest": "0.7.2",
            "installedRoot": root, "effects": {"reopen": [document]},
        }},
        "j4-apply": {"result": identity},
        "j4-update": {"exitCode": 0, "result": {
            "state": "ok", "requestId": request, "response": {"result": terminal},
        }},
        "j4-host-before": {"status": 200, "body": {**host, "processId": 11}},
        "j4-host-after": {"status": 200, "body": {**host, "processId": 22}},
        "j4-reopened": [{
            "exitCode": 0, "resolved": {"id": session, "payload": "installed", "installedRoot": root},
            "result": {"state": "ok", "documents": [{"path": document}]},
        }],
    }


if __name__ == "__main__":
    journey(check, fixture(), owner_only, lambda _: None)
