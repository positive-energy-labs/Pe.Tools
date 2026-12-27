# Sensor-driven loop mode (optional)

For signature-driven campaigns against a fixed defect list without multi-role staffing, freeze a short declaration with the owner before wave 0:
- **Target & sensor:** repo/ref/branch and a deterministic command printing signatures + denominator (run twice to prove determinism before starting).
- **Scope & budget:** frozen signature list (off-list work is `Owed`), stop threshold, actuator config, parallel limit, max **2 attempts per signature**, and ledger path.

## Operating rules

- The controller never edits the tree or merges; dispatch one fresh actuator per disjoint signature/file set and never extend timeouts mid-move.
- A signature closes only when the sensor's next reading stops seeing it; record sensor errors as errors, never zero.
- Record each move as `ADOPT`, `KILL`, or `FALSIFIED` with evidence. Stop when all signatures resolve or after **2 consecutive dry waves** (unchanged signature count).
- If handing off mid-loop, transfer the frozen threshold and dry-wave stop intact so the next thread does not spin forever.
