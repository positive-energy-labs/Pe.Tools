"""Generate the WorkLineage Save As replay."""
from replay_tlc import write_model


ACTIONS = [
    (r'Init /\ same', "Two Save As events are queued", "Both events name the same source and destination pair, a to b."),
    ('Land("e1")', "First event moves Work", "The first event moves its source Work and saves a durable landed record."),
    ('InstallFails("e1")', "First shell install fails", "The first event retains its landed record for its next attempt."),
    ('Land("e2")', "Second event moves its own Work", "The second event has the same path pair but its own event identity, so it moves its source Work."),
    ('InstallOk("e2")', "Second shell install succeeds", "The second event clears its own landed record. The first is still waiting for a retry."),
    ('Land("e1")', "First event retries", "The first event recognizes its own landed record and skips the Work move."),
    ('InstallOk("e1")', "First shell install succeeds", "Both events are installed. Each moved Work exactly once."),
]
FIELDS = ["event1", "event2", "moves1", "moves2", "marked1", "marked2",
          "pair1", "pair2", "installFailures"]
PROJECTION = r"""
Reached ==
    /\ same /\ fails = 1 /\ marks = {}
    /\ \A e \in Events : status[e] = "installed" /\ moves[e] = 1
PrintProjection ==
    PrintT(<<"WORK_LINEAGE_SECTION", tick, status["e1"], status["e2"],
              moves["e1"], moves["e2"], "e1" \in marks, "e2" \in marks,
              Pair("e1"), Pair("e2"), fails>>)
"""


if __name__ == "__main__":
    write_model("WorkLineage", "Two Save As events, one path pair", ACTIONS, FIELDS, PROJECTION,
                "WORK_LINEAGE_SECTION", "lineage.js", "lineageModel")
