window.lineageModel = {
  "title": "Two Save As events, one path pair",
  "source": "ts/tools/kernel-tla/models/WorkLineage.tla",
  "steps": [
    {
      "action": "Init",
      "call": "Init /\\ same",
      "label": "Two Save As events are queued",
      "note": "Both events name the same source and destination pair, a to b.",
      "line": 16,
      "raw": {
        "event1": "queued",
        "event2": "queued",
        "moves1": 0,
        "moves2": 0,
        "marked1": false,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 0
      }
    },
    {
      "action": "Land",
      "call": "Land(\"e1\")",
      "label": "First event moves Work",
      "note": "The first event moves its source Work and saves a durable landed record.",
      "line": 26,
      "raw": {
        "event1": "landed",
        "event2": "queued",
        "moves1": 1,
        "moves2": 0,
        "marked1": true,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 0
      }
    },
    {
      "action": "InstallFails",
      "call": "InstallFails(\"e1\")",
      "label": "First shell install fails",
      "note": "The first event retains its landed record for its next attempt.",
      "line": 38,
      "raw": {
        "event1": "failed",
        "event2": "queued",
        "moves1": 1,
        "moves2": 0,
        "marked1": true,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 1
      }
    },
    {
      "action": "Land",
      "call": "Land(\"e2\")",
      "label": "Second event moves its own Work",
      "note": "The second event has the same path pair but its own event identity, so it moves its source Work.",
      "line": 26,
      "raw": {
        "event1": "failed",
        "event2": "landed",
        "moves1": 1,
        "moves2": 1,
        "marked1": true,
        "marked2": true,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 1
      }
    },
    {
      "action": "InstallOk",
      "call": "InstallOk(\"e2\")",
      "label": "Second shell install succeeds",
      "note": "The second event clears its own landed record. The first is still waiting for a retry.",
      "line": 44,
      "raw": {
        "event1": "failed",
        "event2": "installed",
        "moves1": 1,
        "moves2": 1,
        "marked1": true,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 1
      }
    },
    {
      "action": "Land",
      "call": "Land(\"e1\")",
      "label": "First event retries",
      "note": "The first event recognizes its own landed record and skips the Work move.",
      "line": 26,
      "raw": {
        "event1": "landed",
        "event2": "installed",
        "moves1": 1,
        "moves2": 1,
        "marked1": true,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 1
      }
    },
    {
      "action": "InstallOk",
      "call": "InstallOk(\"e1\")",
      "label": "First shell install succeeds",
      "note": "Both events are installed. Each moved Work exactly once.",
      "line": 44,
      "raw": {
        "event1": "installed",
        "event2": "installed",
        "moves1": 1,
        "moves2": 1,
        "marked1": false,
        "marked2": false,
        "pair1": "ab",
        "pair2": "ab",
        "installFailures": 1
      }
    }
  ],
  "fingerprints": {
    "models/WorkLineage.tla": "a085796119d653163503bd3deedcd975ec2aeb27176f6f2340224a6bb31991d1",
    "models/WorkLineage.cfg": "2141ba2aaf04f6ae3f6f280a059011cfc1b05266e3d3d4557d269389e028ae45",
    "LocalTlc.java": "bbcb5620f3fd0d46b0a5075beada568444d131ae5effb3ae824d172781fa62ae",
    "tla2tools-1.7.4.jar": "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
  }
};
