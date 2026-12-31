# 0082. Pea knows a capability when a coworker's words reach it

The rulings under "What Pea may do" are the owner's, given on 2026-12-29. The measuring mechanism under "How the repo knows" was drawn the same day, read cold by one outside model, and awaits the owner's word.

## Context

Features shipped and stayed unused because Pea had never heard of them, and nothing in the repo could say so. The owner: "these targets are so subjective that I don't know how to even tabulate them nor how to test them in a sustainable reproducible way". The owner was also repeating the same rulings to every dev agent, because no file held them.

Earlier attempts graded a transcript, by eye or with a model. Neither survives a month: a judge grades wording, and the provider's model changes under it. A list of expected tool calls per request was rejected because it fails Pea for finding a better route. For refusals, a "next door" field written at each call site was rejected because the sites number in the hundreds and each would drift alone, and scanning refusal text for a door's name was rejected because it grades wording.

## Decision

### What Pea may do

- Pea may do everything. Only synchronize, save over and discard need the person's clear word, and they are still allowed. A wall that survives carries the burden of proof. The prompt wording lives in [PHILOSOPHY.md](../features/agent/PHILOSOPHY.md).
- On a coworker's PC Pea may press Always Load for Pe's own add-in and leaves a receipt. When asked, Pea may save, synchronize and close a Revit the person opened.
- In a sheet people share, Pea writes into empty cells and suggests where a person already has a value.
- Pea never invents a number an engineer stamps. A firm's own rule, such as how it sizes overcurrent protection, is knowledge that firm supplies. It is not general guidance.
- During beta an update may wipe databases and stores when a schema changes. Pea knows this and says it. Nobody builds a migration.
- Autodesk sign-in exists so Pea reaches ACC and APS without anyone distributing keys. The operations behind it will grow.
- Operations and the domain library come first. UI is a layer added after, as the surface a person and Pea share.
- What only a developer needs (switching Revit seats, `pe-revit`, this repo's rules about Revit) never enters Pea's guidance.

### How the repo knows

- **An ask is the stored truth.** It holds what a coworker types, in words that never name the feature, with the doors that should answer it and the readback that proves it done. Asks live in `eval/pea/asks/`, one file per capability family. `pnpm --dir ts asks --help` is the contract.
- **Each rung is its own kind of number, and no two are averaged.** Built and Told are guards. Found is a ratchet in the fast gate. Opens is dated evidence from a drive. Gets there is a rate over several real Pea turns. Used is a count from the field. Told and Found are two ways to be reachable, not steps in a chain.
- **Pass is read back, never judged.** An ask passes when its `done` readback is true and its `never` readback is untouched. Which doors Pea called is diagnosis. A run the harness could not set up is blocked, not failed. No model grades a run.
- **The rung below is the control for the rung above.** One drive per ask sets the state, can open the door itself, and reads the result back. When the door opens on a build and Pea still stops or asks, that is a needless stop, and it is counted, not argued.
- **A Pea run is comparable only under stated conditions:** the installed build, a pinned model and effort, a plain coworker home, a fresh copy of the sample model, and several runs per ask. Compare suite totals, not one ask's flip. Across months, rerun anchor asks on the old build the same day, because the provider's model moves too.
- **Every refusal code names its next door** in one typed table, joined where the refusal is rendered. A code with no next door strands Pea, and the count of those only shrinks.
- **A held-out set** in `.private/` is never read while guidance is written, so guidance cannot be fitted to the asks.
- **The first full baseline** runs on the demo box after nearly every door is fixed and guidance has had one pass.

## Consequences

A new operation or skill with no ask fails the fast gate, with a sentence that says why. An ask with no doors is allowed and records a gap. When an ask stops being found, the fix is the title, the search terms or the ranker, never the ask's words.

Found, measured from the whole sentence, reads lower than Pea does, because Pea searches with a few keywords. A second reading from the queries Pea really typed is owed.

A Pea run costs Revit minutes and model tokens, so it runs on demand and never in the gate. Because Pea may save over and discard, every run works on a disposable copy.

Three passes out of three still leaves a wide interval. Add asks before adding repeats, and treat a single ask's result as an anecdote.

## Amended 2026-12-31, kaitpw

- **Asks do not rank work.** What coworkers ask is limited by what they believe Pea can do and by what they were told. They had not asked for Manual J, pressure drop or duct routing because Pea could not do them. Asks stay as a bank of prompts in a coworker's words; the work is chosen by the test in [ADR 0083](0083-libraries-are-capabilities-runs-own-effects.md).
- **Found is withdrawn as a ratchet.** It fed the ranker a whole sentence, which Pea never does, and it was static. Nothing static counts as proof that Pea got more capable. The signal is real Pea in real Revit, on the least capable models we use.
- **An ask's doors are not graded.** They were a guess made when the ask was written. Which doors Pea used is read from the trace of a real turn.
- **A matter of taste is picked blind by the owner.** Readback cannot settle a duct layout or an authored family. The facts are read back first; then the owner sees two valid results with their origin hidden and picks one. No model grades a run; that stands.
