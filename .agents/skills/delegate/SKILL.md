---
name: delegate
description: Route work to subagents with right-sized reasoning effort, clean briefs, counsel, and session handoffs. Trigger on "delegate", "fan out", "subagents", "swarm", "send off some agents", "fresh context", "research this", "you stay the orchestrator", "conserve limits", "handoff", "hand off", or before any multi-agent fan-out. Not for unattended multi-role campaigns (see `crusade`) or tool mechanics (see `execute`).
argument-hint: "What can leave this context, and what needs main-thread judgment?"
scope: general
---
# Delegate

Keep the main thread clear for judgment, synthesis, and discussion. Delegate sustained independent implementation, research, and verification by default—give each child a sharp brief, clean context, and right-sized reasoning effort.

## Sizing: reasoning effort first

Lower reasoning on a strong model usually beats higher reasoning on a weaker one at similar cost. **Default ceiling: `high`.** To change effort alone, set only `target.options`.

- **`low` (default for quick bounded children):** targeted reads, single-module edits, focused checks, straightforward tasks with a clear brief.
- **`medium`:** grinding execution, multi-file design, nuanced reviews, complex debugging, or work requiring real taste.
- **`high`:** only when the problem is genuinely hard or deeply ambiguous. Rarely `xhigh`, never `max` or `ultrathink`.
- **No 1-child deputy layers.** Only add a lead/coordinator layer when it manages real parallelism—never to supervise one serial child.

## Briefs, counsel & handoffs

- **Don't bias the reader.** Give research and review agents the question, primary evidence, and constraints—never the conclusion you hope they confirm.
- **Cold readers as a first-class tool.** A cold reader is a fresh thread with zero author history, given only primary artifacts (code, diff, contract) and a sharp question. Use one before briefing writers on a messy seam, for a review `AGENTS.md` requires, or to redraw a design that a fix round did not settle.
- **Preempt structural smells with a 5-Line Seam Contract (never line-by-line blueprints).** For briefs touching state, lifecycle, persistence, or cross-stack contracts, settle 5 invariants in ~60–100 words: (1) **Source of Truth** (single canonical owner), (2) **Identity Key** (exact unit of work/state), (3) **Effect Stamper & Durability** (what persists before dispatch/stamping and how uncertainty surfaces), (4) **Wire/Package Boundary** (single generated schema; off-limits internals), (5) **Deleted Owner** (old check/fallback that dies). If you cannot write those 5 lines in 2 minutes, run a 10-minute pre-code cold smeller before writing code.
- **Reviews follow `AGENTS.md`.** Give the reviewer the Seam Contract to check against.
- **Real counsel means objections, not transcript reading.** For contested architecture or cross-thread alignment, gather sealed independent readings first, then relay each side's concrete objections back and forth until positions converge or the split is sharp. Reading another thread's log is not consulting it.
- **Parallel-first DAG launch with contract-first forking.** On any multi-part request, map disjoint leaves upfront and launch all unblocked worktrees in the same turn. Land any shared contract (types, schema, or 5-Line Seam Contract) on a base commit first, cut every writer's worktree from that exact SHA with a disjoint file set, and share settled contracts verbatim. Never cherry-pick a child's work—merge cleanly.
- **One focused ask per follow-up.** Reuse a primed thread for follow-ups on the same terrain; start a fresh thread for independent readings or checks.
- **Primary sources for research.** Read official docs, specs, or locally cloned source; cite concrete paths/lines.
- **Handoffs (delegate reporting back to parent):** A subagent started as a child will wake the parent with a closing response. Rely on this as the primary communication channel rather than sending messages. A partial progress update or a report send before ending generation is noise.
- **Handoffs (passing a session across threads):** Produce a copyable block with only the goal, hard facts, **active worktree path(s), repo scope, latest dated owner rulings, existing artifacts**, exact pointers (paths, SHAs, ledger lines), first command, and open questions—no opinions of your own, in the owner's voice when requested, and redact secrets.

## This repo

- **Who does the work:** Leave `target` out, so the child runs on your own provider. Name another provider only for an outside opinion (cold read, review, contested design) or when the owner asks. Fable is rationed: say why in one line. Sol is for mechanical work, not code.
- **OS and desktop capabilities this host lacks** (`windows-desk` for Revit, WPF, MSI): hand off the committed SHA through your environment's remote dispatcher, or report the exit-5 `NEEDS` line (`execute`).
