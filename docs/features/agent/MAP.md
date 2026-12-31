---
status: owner-approved 2026-12-31
date: 2026-12-31
companion_adr: 0082-pea-knows-a-capability-when-a-coworkers-words-reach-it.md, 0083-libraries-are-capabilities-runs-own-effects.md (both amended 2026-12-31)
delete_when: every outcome under Done when is proven
---

# Map: Pea does the hard jobs

[ADR 0083](../../adr/0083-libraries-are-capabilities-runs-own-effects.md) landed the wire: four tools, one `run`, a compiler-derived index. It did not make Pea do more. The first plan from there gave every capability family a library entry and ranked the work by what coworkers had asked for. Both were wrong. Coworkers ask only for what they believe Pea can do. And Pea already does ordinary Revit work with the raw API, so a library there buys nothing. This map spends on three things: the shared machinery every job needs, a few jobs Pea cannot do alone, and how Pea is introduced.

## Done when

- trust: On installed Pea a designer sees a run's progress, stops a write, reconnects, and runs again on the same model; a failed script returns a reason Pea corrects on its next try.
- sight: Pea captures the Revit view it just changed, on the installed build, and a trace shows it acting on what it saw.
- drop: Sol and Sonnet each return one fan's pressure drop that matches a hand-worked case, with every input sourced or left blank.
- schedule: Sol and Sonnet each check a schedule against a submittal and fix the differences; every corrected cell matches its cited page and no other row changed.
- family: Sol and Sonnet each bring a family into agreement with its submittal, by correcting a loaded one and by making a new one; every type loads and places in a fresh project, and dimensions and connectors match the cited pages.
- table: The owner corrects one schedule against a submittal in the table and again through chat; the table is faster and its readback has no wrong row.
- verdicts: Every library Pea is told about has a recorded raw-first result: keep it, fix its door, or stop telling Pea about it.
- transfer: After one demonstration, a coworker brings a job of their own, asks unaided, and uses the checked result in a project copy.

## Rulings (owner)

Standing:

- Nothing static counts as proof that Pea got more capable. The signal is real Pea in real Revit.
- Pea is tested on Sol and Sonnet only.
- The ask goes through the real chat, typed into the UI.
- Pea never needs the `pea` CLI.
- Public stays public; `internal` is a wall and carries a wall's burden.
- Where the outcome is a matter of taste, the owner picks blind between two results. No model grades a run.

New on 2026-12-31:

- **What coworkers ask is limited by what they believe Pea can do.** They have not asked for Manual J, pressure drop or duct routing because Pea cannot do them yet. Field asks are not a measure of need, and work is not ranked by them.
- **A domain library is built only where Pea cannot do the job easily on its own, or where a UI on top pays off.** Schedules probably need no library, but a good table has a huge payoff. Authoring families and imposing a parameter standard are indispensable and extremely complex.
- **Detailed drafting probably deserves no domain.** Open to dispute with evidence.
- **Be ambitious and strategic about where energy goes, and about how Pea is postured.**
- **Three jobs are tied for most important:** pressure drop, a submittal against a schedule, and a submittal against or into a family. Creating schedules and managing a standard across many families are mostly the owner's own work, so they follow.
- **The four questions below stand.**
- **Code that fails the test is deleted,** once it is clear what each piece is.

## The test a library must pass

Four questions, asked in order. Their full wording and reasons are in [ADR 0083](../../adr/0083-libraries-are-capabilities-runs-own-effects.md), amended 2026-12-31.

1. Raw first: can a weak model do it with the raw Revit API in three tries?
2. Would anyone notice a wrong answer?
3. Does a surface pay off for the person?
4. How many hours does it save?

Raw does not mean unmentioned. Pea's pitch names the raw jobs too, because people ask only for what they have heard of.

Where things sit on 2026-12-31. These were placed by reading the code; none is tested yet.

| Pile | Capability | State |
|---|---|---|
| Bet | Parameter standard | Engine works. No skill says "make this job match our standard", and no standard is saved. |
| Bet | Authoring families | Callable with a good skill. No family yet accepted under the owner's bar. |
| Bet | Pressure drop | Engine and screen exist. The skill teaches a call that always fails. |
| Bet | The house read from the model, for loads | The read exists; only proofs use it. Manual J is gated. |
| Bet | Clearance across linked models | Usable and advertised. |
| Bet, later | Duct routing | One trunk plus branches. Layout is taste. |
| Surface | Schedules and tables | Reads and reviewed writes work. The page is thin. Pea should use its cell matching, because writing the wrong row is silent. |
| Raw | Sheets, drafting views, tags, stripping a model, lookups | Pea did these in the field with plain scripts. |

## Where we start

- A real Pea turn can run with nobody present. The engine runs on one machine and reaches Pea's tools on the demo box, where endpoint protection blocks agent engines. `ts/tests/proofs/hold.proof.ts` keeps one Revit and its Host up for it. Sol and Sonnet each finished a turn this way on 2026-12-31.
- In that drive Sonnet answered with raw Revit API and read back true. Sol first tried the call our pressure-drop skill teaches, failed twice on "Member language mismatch", then went raw and guessed two rooms. So Sol met a broken door; it did not prefer raw.
- In the field, about one script call in five failed with no usable reason. The friction coworkers typed was about Pea itself: is it running, how to reconnect, a stuck run that refused every later script.
- Pea cannot see a Revit view. The longest field session was twenty messages of a coworker describing what a drawing looked like.
- `find` shows 100 symbols and no `Pe.Revit.*` library, though the prompt and skills name several.

## Steps

Each step ends on evidence from real Revit, on Sol and Sonnet.

### 1. Trust and sight

The machinery every job uses. It comes first: selling an ambitious Pea on a session that wedges teaches coworkers it is a toy.

- A failed script says why. A compile error returns the misused type's signatures.
- A stuck run can be cleared, Stop reaches a run, and a run shows that it is running.
- `look` captures a Revit view (`ts/apps/host/src/app.ts`), on the installed build too (`ts/apps/host/src/plugin.ts`).
- A large result is readable by an engine on another machine (`ts/packages/mcps/src/shared/spill.ts`).
- A member with several arguments returns the right number, proven by a known answer (`ts/apps/host/src/runs/bridge.ts`).
- The prompt and skills name only calls that work: the pressure-drop skill's read, and the two `pea` CLI lines.
- The field queries read the new event, so the one continuous real signal stays lit.
- Pea reads a submittal and cites the page for each value it takes. Two of the three first bets start from one.
- A trace is kept for every test turn: the ordered tool calls joined to run receipts, with Pea's last claim beside the readback. The ask is typed into the UI; a thread launched by another agent is told who sent it and can read the answer there.
- A test session holds only Pea's tools, so two models can be compared.

### 2. Raw-first verdicts

Run question 1 on each library Pea is told about, and on each candidate before it is built. Record the verdict.

The gate stops scoring whether an ask's whole sentence finds its door. Pea searches with a few keywords, and the score is static. The asks stay as a bank of prompts in a coworker's words; which doors Pea used is read from the trace.

- Raw passes true: stop telling Pea about the library. Delete it only after checking who else calls it.
- Raw fails on API quirks: improve the error and add one runnable example.
- Raw fails on geometry, state across documents, or invented arithmetic: the library stays.
- Pea misses a library that would have helped: fix its door, and confirm unaided on a fresh case.

A fuller paired trial is for a contested, costly library only: four cases with one held out, two repeats, both arms, both models, arms alternating. A stamped number needs no trial to justify its code; its trial asks whether Pea finds the code and uses it correctly.

### 3. The bets, one at a time

Each bet ends on installed Pea, checked by a second path, with one unseen case reserved before any guidance is written. A raw win closes a bet as readily as a library win.

The first three are tied for importance. The order is by cost, cheapest first.

1. **Pressure drop.** Fix the door, prove one fan end to end, ship the number with its inputs and sources.
2. **A submittal against a schedule.** Pea finds the differences and fixes them through the table's cell matching, because writing the wrong row is silent. The table surface is the same bet seen by the person.
3. **A submittal against or into a family.** Correct a loaded family to its submittal, then make a new one from a submittal. A new family carries the firm's parameters, so one saved standard is an input here.

Then, for the owner's own work: imposing a standard across many families, and creating schedules.

The index becomes true for what the bets expose: an entry type and everything its signatures mention. It is not a census of 7,000 symbols.

### 4. Posture

- Pea's prompt treats an ask as a deliverable, and offers one concrete next step only when the live model shows one.
- First open shows a few jobs grounded in the open model, hard ones and raw ones both.
- The owner introduces Pea by the two-hour chore, not the macro.
- Each finished bet gets one demonstration to the team, with its limits stated.
- Asks come from the owner's list of ambitious jobs and from designers walking through yesterday's rework. The field messages supply wording and friction, with test prompts dropped.

### 5. Retire

Stop advertising what failed the test, then delete it after a caller check. The `pea` CLI goes when the browser works through `run`, on its own schedule: the run worker must be able to import `@pe/browser` and start a process (`ts/apps/host/src/runs/worker.ts`, `ts/apps/host/src/runs/runner.ts`).

## Not in this map

- A slice for every capability family, and a stop rule of zero uncovered families.
- Ranking by field demand.
- Library use as proof.
- A card experiment. Missing cards and broken calls are bugs to fix; richer cards are tested only where discovery still fails.
- Later bets, in order: the house from the model into the load tool, duct routing, our own Manual J.

## Redraw when

- A bet passes its rehearsed cases and fails the unseen one.
- Raw beats a library we are betting on.
- A wrong stamped number reaches a coworker.
