window.kernelModel = {
  "title": "Recovering a Work command",
  "source": "ts/tools/kernel-tla/models/WorkCommit.tla",
  "steps": [
    {
      "action": "Init",
      "call": "Init /\\ hop = \"move\" /\\ store[\"r2\"].to = NONE",
      "label": "Work is staged",
      "note": "The draft contains value a at edit version 1.",
      "line": 48,
      "raw": {
        "workVersion": 1,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "none",
        "consumedVersion": 0,
        "consumedValue": "unset",
        "native": "none",
        "retirementVersion": 0,
        "executor": "idle",
        "executorEntries": 0,
        "revitWrites": 0,
        "crashes": 0,
        "retirementQueued": false,
        "retirementStarted": false
      }
    },
    {
      "action": "Admit",
      "call": "Admit",
      "label": "Command takes version 1",
      "note": "The host arms the durable row and enters the executor once.",
      "line": 200,
      "raw": {
        "workVersion": 1,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "armed",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "none",
        "retirementVersion": 0,
        "executor": "running",
        "executorEntries": 1,
        "revitWrites": 0,
        "crashes": 0,
        "retirementQueued": false,
        "retirementStarted": false
      }
    },
    {
      "action": "Dispatch",
      "call": "Dispatch",
      "label": "Command dispatches to Revit",
      "note": "The host checks that Work still matches version 1 before sending the native write.",
      "line": 208,
      "raw": {
        "workVersion": 1,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "dispatched",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "running",
        "retirementVersion": 0,
        "executor": "running",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 0,
        "retirementQueued": false,
        "retirementStarted": false
      }
    },
    {
      "action": "Edit",
      "call": "Edit /\\ (doc.val)' = \"a\" ",
      "label": "Another writer restages the same value",
      "note": "Work advances to version 2 while the native write runs. Its value is still a.",
      "line": 184,
      "raw": {
        "workVersion": 2,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "dispatched",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "running",
        "retirementVersion": 0,
        "executor": "running",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 0,
        "retirementQueued": false,
        "retirementStarted": false
      }
    },
    {
      "action": "Crash",
      "call": "Crash",
      "label": "Host crashes",
      "note": "The executor stops. The durable row still records the outstanding native write.",
      "line": 309,
      "raw": {
        "workVersion": 2,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "dispatched",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "running",
        "retirementVersion": 0,
        "executor": "idle",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 1,
        "retirementQueued": false,
        "retirementStarted": false
      }
    },
    {
      "action": "SdkAnswer",
      "call": "SdkAnswer",
      "label": "SDK proves the write succeeded",
      "note": "The host records native success and version 1 as the retirement target.",
      "line": 230,
      "raw": {
        "workVersion": 2,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "answered",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "succeeded",
        "retirementVersion": 1,
        "executor": "idle",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 1,
        "retirementQueued": true,
        "retirementStarted": false
      }
    },
    {
      "action": "Recover",
      "call": "Recover",
      "label": "Recovery checks the retirement target",
      "note": "The recorded target is version 1. The current version is 2, so the newer edit stays staged.",
      "line": 282,
      "raw": {
        "workVersion": 2,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "answered",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "succeeded",
        "retirementVersion": 1,
        "executor": "idle",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 1,
        "retirementQueued": true,
        "retirementStarted": true
      }
    },
    {
      "action": "RecordRetire",
      "call": "RecordRetire",
      "label": "Host records retirement complete",
      "note": "The row records retirement complete after the conditional check. There has been one executor entry and one native dispatch.",
      "line": 261,
      "raw": {
        "workVersion": 2,
        "workValue": "a",
        "workRetired": false,
        "rowPhase": "retired",
        "consumedVersion": 1,
        "consumedValue": "a",
        "native": "succeeded",
        "retirementVersion": 1,
        "executor": "idle",
        "executorEntries": 1,
        "revitWrites": 1,
        "crashes": 1,
        "retirementQueued": true,
        "retirementStarted": false
      }
    }
  ],
  "fingerprints": {
    "models/WorkCommit.tla": "a93b8a864570296b0f12fee459081d1f76f04967023091822f90eeee7bbb428f",
    "models/WorkCommit.cfg": "8d344eea4c077cfbb7b83f934b38a8812ac809e7b06db75bd6ed217cba0ab89a",
    "LocalTlc.java": "bbcb5620f3fd0d46b0a5075beada568444d131ae5effb3ae824d172781fa62ae",
    "tla2tools-1.7.4.jar": "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
  },
  "scenarios": {
    "clean": {
      "title": "Uninterrupted write",
      "steps": [
        {
          "action": "Init",
          "call": "Init /\\ hop = \"move\" /\\ store[\"r2\"].to = NONE",
          "label": "Work is staged",
          "note": "The draft contains value a at edit version 1.",
          "line": 48,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "none",
            "consumedVersion": 0,
            "consumedValue": "unset",
            "native": "none",
            "retirementVersion": 0,
            "executor": "idle",
            "executorEntries": 0,
            "revitWrites": 0,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "Admit",
          "call": "Admit",
          "label": "Command takes version 1",
          "note": "The host arms the durable row and enters the executor once.",
          "line": 200,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "armed",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "none",
            "retirementVersion": 0,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 0,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "Dispatch",
          "call": "Dispatch",
          "label": "Command dispatches to Revit",
          "note": "The host checks that Work still matches version 1 before sending the native write.",
          "line": 208,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "dispatched",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "running",
            "retirementVersion": 0,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "NativeAnswer",
          "call": "NativeAnswer",
          "label": "Revit returns success",
          "note": "The running executor records native success and version 1 as the retirement target.",
          "line": 223,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "answered",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "LiveRetire",
          "call": "LiveRetire",
          "label": "Executor retires version 1",
          "note": "The recorded target is still current, so the running executor retires that edit.",
          "line": 268,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": true,
            "rowPhase": "answered",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": true
          }
        },
        {
          "action": "RecordRetire",
          "call": "RecordRetire",
          "label": "Host records retirement complete",
          "note": "The row records retirement complete after the conditional check. There has been one executor entry and one native dispatch.",
          "line": 261,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": true,
            "rowPhase": "retired",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "idle",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        }
      ]
    },
    "unchanged": {
      "title": "Original edit still staged",
      "steps": [
        {
          "action": "Init",
          "call": "Init /\\ hop = \"move\" /\\ store[\"r2\"].to = NONE",
          "label": "Work is staged",
          "note": "The draft contains value a at edit version 1.",
          "line": 48,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "none",
            "consumedVersion": 0,
            "consumedValue": "unset",
            "native": "none",
            "retirementVersion": 0,
            "executor": "idle",
            "executorEntries": 0,
            "revitWrites": 0,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "Admit",
          "call": "Admit",
          "label": "Command takes version 1",
          "note": "The host arms the durable row and enters the executor once.",
          "line": 200,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "armed",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "none",
            "retirementVersion": 0,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 0,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "Dispatch",
          "call": "Dispatch",
          "label": "Command dispatches to Revit",
          "note": "The host checks that Work still matches version 1 before sending the native write.",
          "line": 208,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "dispatched",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "running",
            "retirementVersion": 0,
            "executor": "running",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 0,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "Crash",
          "call": "Crash",
          "label": "Host crashes",
          "note": "The executor stops. The durable row still records the outstanding native write.",
          "line": 309,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "dispatched",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "running",
            "retirementVersion": 0,
            "executor": "idle",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 1,
            "retirementQueued": false,
            "retirementStarted": false
          }
        },
        {
          "action": "SdkAnswer",
          "call": "SdkAnswer",
          "label": "SDK proves the write succeeded",
          "note": "The host records native success and version 1 as the retirement target.",
          "line": 230,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": false,
            "rowPhase": "answered",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "idle",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 1,
            "retirementQueued": true,
            "retirementStarted": false
          }
        },
        {
          "action": "Recover",
          "call": "Recover",
          "label": "Recovery checks the retirement target",
          "note": "The recorded target and current edit are both version 1, so recovery retires that edit.",
          "line": 282,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": true,
            "rowPhase": "answered",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "idle",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 1,
            "retirementQueued": true,
            "retirementStarted": true
          }
        },
        {
          "action": "RecordRetire",
          "call": "RecordRetire",
          "label": "Host records retirement complete",
          "note": "The row records retirement complete after the conditional check. There has been one executor entry and one native dispatch.",
          "line": 261,
          "raw": {
            "workVersion": 1,
            "workValue": "a",
            "workRetired": true,
            "rowPhase": "retired",
            "consumedVersion": 1,
            "consumedValue": "a",
            "native": "succeeded",
            "retirementVersion": 1,
            "executor": "idle",
            "executorEntries": 1,
            "revitWrites": 1,
            "crashes": 1,
            "retirementQueued": true,
            "retirementStarted": false
          }
        }
      ]
    }
  }
};
window.kernelModel.scenarios.restaged = {
  title: "Same value, newer edit",
  steps: window.kernelModel.steps
};
