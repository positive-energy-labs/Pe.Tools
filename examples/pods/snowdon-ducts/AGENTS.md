# Snowdon Ducts Pod

Notes for a person reading this folder. An agent learns this Pod from `skills/duct-loss/SKILL.md`, the only guidance here that reaches it.

- Identity is the manifest id `snowdon-ducts`; the folder name is an address only. The skill lists the keys.
- `Census` and `InspectRun` are read-only. `CoefficientExperiment` mutates (it writes duct Comments): run it only on a disposable copy of the sample, and only after the person approves.
- Read the model before claiming anything. Element ids differ per open lifetime; discover them, never hard-code them, and revalidate before acting.
- Nothing made at run time is in this folder. The Page's note is the cell `pod.json` declares, kept by the host per model; it and every run's output are this machine's state, and none of them travel with the Pod.
- Edit this Pod in place. Give a separate derivative its own manifest id.
