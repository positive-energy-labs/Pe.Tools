"""Generate the WorkCommit retirement replays."""
import json

from replay_tlc import HERE, build_model


COMMON_START = [
    (r'Init /\ hop = "move" /\ store["r2"].to = NONE', "Work is staged", "The draft contains value a at edit version 1."),
    ("Admit", "Command takes version 1", "The host arms the durable row and enters the executor once."),
    ("Dispatch", "Command dispatches to Revit", "The host checks that Work still matches version 1 before sending the native write."),
]
RESTAGE = (r"""Edit /\ (doc.val)' = "a" """, "Another writer restages the same value", "Work advances to version 2 while the native write runs. Its value is still a.")
CRASH_AND_ANSWER = [
    ("Crash", "Host crashes", "The executor stops. The durable row still records the outstanding native write."),
    ("SdkAnswer", "SDK proves the write succeeded", "The host records native success and version 1 as the retirement target."),
]
CLEAN_ANSWER_AND_RETIRE = [
    ("NativeAnswer", "Revit returns success", "The running executor records native success and version 1 as the retirement target."),
    ("LiveRetire", "Executor retires version 1", "The recorded target is still current, so the running executor retires that edit."),
]
RECORD_RETIRE = ("RecordRetire", "Host records retirement complete", "The row records retirement complete after the conditional check. There has been one executor entry and one native dispatch.")
FIELDS = [
    "workVersion", "workValue", "workRetired", "rowPhase", "consumedVersion", "consumedValue", "native",
    "retirementVersion", "executor", "executorEntries", "revitWrites", "crashes",
    "retirementQueued", "retirementStarted",
]
PROJECTION = r"""
Reached ==
    /\ row.phase = "retired" /\ row.native = "succeeded"
    /\ row.consumed = 1 /\ row.retire = 1
    /\ doc.val = row.val
    /\ body = "idle" /\ entries = 1 /\ revit = 1
PrintProjection ==
    \* The row's initial value is a model default. An absent row has no consumed value.
    PrintT(<<"WORK_COMMIT_SECTION", tick, doc.v, doc.val, doc.retired,
              row.phase, row.consumed, IF row.phase = "none" THEN "unset" ELSE row.val,
              row.native, row.retire,
              body, entries, revit, crashes, drain, retiring>>)
"""


def checked_replay(title, branch, final_state):
    actions = [*COMMON_START, *branch, RECORD_RETIRE]
    projection = PROJECTION.replace("PrintProjection ==", f"    /\\ {final_state}\nPrintProjection ==")
    return build_model("WorkCommit", title, actions, FIELDS, projection, "WORK_COMMIT_SECTION")


if __name__ == "__main__":
    clean = checked_replay(
        "Uninterrupted write", CLEAN_ANSWER_AND_RETIRE,
        r"doc.v = 1 /\ doc.retired /\ crashes = 0",
    )
    restaged = checked_replay(
        "Same value, newer edit",
        [RESTAGE, *CRASH_AND_ANSWER,
         ("Recover", "Recovery checks the retirement target",
          "The recorded target is version 1. The current version is 2, so the newer edit stays staged.")],
        r"doc.v = 2 /\ ~doc.retired /\ crashes = 1",
    )
    unchanged = checked_replay(
        "Original edit still staged",
        [*CRASH_AND_ANSWER,
         ("Recover", "Recovery checks the retirement target",
          "The recorded target and current edit are both version 1, so recovery retires that edit.")],
        r"doc.v = 1 /\ doc.retired /\ crashes = 1",
    )
    assert clean["fingerprints"] == restaged["fingerprints"] == unchanged["fingerprints"]
    restaged_title = restaged["title"]
    restaged["title"] = "Recovering a Work command"
    restaged["scenarios"] = {
        "clean": {"title": clean["title"], "steps": clean["steps"]},
        "unchanged": {"title": unchanged["title"], "steps": unchanged["steps"]},
    }
    (HERE / "model.js").write_text(
        "window.kernelModel = " + json.dumps(restaged, ensure_ascii=False, indent=2) + ";\n"
        "window.kernelModel.scenarios.restaged = {\n"
        f"  title: {json.dumps(restaged_title)},\n"
        "  steps: window.kernelModel.steps\n"
        "};\n",
        encoding="utf-8",
    )
