---
name: retro
description: Measure past threads, runs, or session history, surface systemic signals, and route fixes to the lowest durable level. Trigger on "retro", "retrospective", "after-action", "mine this thread", "mine session history", "catch me up on", "how did the run go", "how did the crusade go", "what did that session cost", "why was that thread so expensive", "what went wrong in those threads", "session census", or "find systemic signals". Not for repo code search.
argument-hint: "Which threads, run, or time window—and what felt off?"
scope: repo
---
# Retro

Measure what actually happened, pair it with what felt wrong, and turn systemic signals into durable fixes—starting at the lowest level of the Strength Ladder (types, guards, tooling) and reaching for prompt/skill edits last.

**Never edit skills or prompts from inside the thread that did the work.** Meta-reflection inside an active work context overfits to one turn and adds ceremony. Land code, guard, and tooling fixes directly; when skills themselves need pruning or rewriting, bring the retro signals into a fresh thread.

## Scripts (`.agents/skills/retro/scripts/`)

| Verb | Command / Usage | Produces |
|---|---|---|
| `thread` | Use T3 `t3_thread_read` (messages/activity paged by item id) + `t3_thread_search` | Rulings, landings, owed lines, steers with item IDs in chat (never paste full transcripts into context) |
| `retro` | `python .agents/skills/retro/scripts/retro.py --out .artifacts/runs/retro-YYYYMMDD-<slug> [--tree] [--branch B --base SHA] [--cycles TID] <thread-prefix>...` | `retro.json`, `retro.html`, and with `--tree`, `swimlanes.html` (redraw via `swimlanes.py <run-dir>`) |
| `pulse` | `python .agents/skills/retro/scripts/pulse.py <base> <tip> [--map <MAP.md>] [--all]` | One-screen code churn, health counts, merge conflict cost, and estimate scoring |
| `cycle` | `python .agents/skills/retro/scripts/cycle.py <run-dir> --root <thread> --branch <branch> --map <MAP.md> [--if-older-than <min>]` | `cycle/<n>.md` snapshot for a running `crusade` root |
| `cadence` | `python .agents/skills/retro/scripts/cadence.py <run-dir> --map <MAP.md> --root <thread>` | `cadence.html`: proof stamps vs. merges, voids, waves, owner messages on one axis |
| `corpus` | `python .agents/skills/retro/scripts/corpus/run.py --project <id> --since <UTC> --until <UTC> --out .artifacts/runs/retro-YYYYMMDD-<slug>` | Project-wide events, threads, epochs, shards, commit attribution, survival, `retro.html` (`--stages` reruns one stage; label roles via `scripts/corpus/label_brief.md` + `merge_labels.py` + `render.py`) |
| `extract` | `python .agents/skills/retro/scripts/extract_sessions.py --out .artifacts/runs/deterministic-YYYYMMDD-<slug> [--since YYYY-MM-DD]` | Reconciled Claude CLI + Codex rollout stores (`inventory.json`, `sessions.jsonl`, `turns.jsonl`) |
| `loop-metrics` | `python tools/loop-metrics.py --since YYYY-MM-DD --out <run-dir>/loop-metrics` | Command failure rates, timeouts, blind retries |

## Measurement rules

- **Freeze scope first:** thread IDs, UTC window, base commit (plan SHA), and tip commit (last merge of integration branch—not a moving branch name). Find run threads from `git log --format="%(trailers:key=T3-Thread,valueonly)" <base>..<tip>` plus the run roster. Pass partner top-level threads as extra roots to `retro.py --tree`.
- **Pair code with sessions:** always run `pulse.py` alongside `retro.py`—deleted lines are progress too.
- **Compare against a good run** of similar shape when one exists; otherwise state clearly that no baseline was compared.
- **Respect evidence boundaries:**
  - Active hours sum overlapping runs (upper bound on occupancy, not labor). Wait cause is the sender of the next wake. Unpriced models leave cost blank, never zero.
  - Count canonical authored turns, not projection copies (`role=user` includes relayed briefs—verify provenance before counting user intent). Infer roles from records, never from agent self-reports.
  - **Never print raw session text to chat/terminal** (retained transcripts can contain credentials). Keep raw extracts in `.artifacts/runs/`; cite short verified excerpts or provenance IDs.
  - Disclose retention boundaries, parse errors, and unproven gaps honestly.

## Analysis & turning signals into fixes

- **No blame, name the mechanism.** Pair what the owner felt with what the instruments measured. A feeling without measurement is a lead; a measurement without pain is a gauge.
- **Rank findings by Strength Ladder level (lowest first):**
  1. **Code / types / architecture** (make the failure impossible)
  2. **Guards / tests / ratchets / tooling** (catch or automate it mechanically)
  3. **Process / role boundary** (`crusade` or workflow change)
  4. **Prompt / skill edit** (last resort—propose for a fresh thread)
- **Present findings in chat** (compact, anchored to thread/turn/item IDs and exact commands): 2-sentence outcome, frozen scope, code pulse + where hours/cost went, ranked systemic findings table (`mechanism | cost | anchor | ladder level | proposed fix`), copy/don't-copy contrast from the good run, and open questions.
- **Route fixes cleanly:** Land approved code/guard/tooling fixes, file durable verdicts in `docs`, or hand off skill-pruning proposals to a fresh thread.
