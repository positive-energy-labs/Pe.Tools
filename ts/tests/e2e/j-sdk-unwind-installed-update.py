"""Verify the owner's installed-update receipt and independent host/Revit observations."""

from datetime import datetime

from sdk_unwind_support import journey, require


def check(observe):
    plan = observe("j4-plan")
    update = observe("j4-update")
    before = observe("j4-host-before")
    after = observe("j4-host-after")
    restored = observe("j4-reopened")
    require(update["planId"] == plan["planId"] and update["outcome"] == "applied",
            "The approved update plan did not apply")
    require(update["timings"] and all(timing["elapsedMs"] >= 0 for timing in update["timings"]),
            "Installed update has no measured timings")
    require(before["lane"] == after["lane"] == "installed", "The observations are outside the installed lane")
    require(before["version"] == plan["current"] and after["version"] == plan["latest"]
            and before["instanceId"] != after["instanceId"], "Candidate host identity was not observed")
    require(restored and sorted(plan["documents"]) == sorted(doc["path"] for doc in restored),
            "The planned document set did not reopen")
    last_reopen = max(datetime.fromisoformat(doc["reopenedAt"]) for doc in restored)
    require(datetime.fromisoformat(after["observedAt"]) < last_reopen,
            "Successor health was not observed before the last document reopened")


def owner_only(_args, _verify):
    raise SystemExit("J4 requires the owner-approved installed drive. Verify its observations with --evidence.")


if __name__ == "__main__":
    journey(check, {
        "j4-plan": {"planId": "fixture-plan", "current": "0.7.1", "latest": "0.7.2", "documents": ["A.rvt"]},
        "j4-update": {"planId": "fixture-plan", "outcome": "applied", "timings": [{"elapsedMs": 100}]},
        "j4-host-before": {"lane": "installed", "version": "0.7.1", "instanceId": "old"},
        "j4-host-after": {"lane": "installed", "version": "0.7.2", "instanceId": "new",
                          "observedAt": "2026-12-02T20:00:01Z"},
        "j4-reopened": [{"path": "A.rvt", "reopenedAt": "2026-12-02T20:00:03Z"}],
    }, owner_only, lambda _: None)
