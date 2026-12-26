---
name: delegate
description: Route work to subagents with right-sized reasoning effort, clean briefs, counsel, and session handoffs. Trigger on "delegate", "fan out", "subagents", "swarm", "send off some agents", "fresh context", "research this", "you stay the orchestrator", "conserve limits", "handoff", "hand off", or before any multi-agent fan-out. Not for unattended multi-role campaigns (see `crusade`) or tool mechanics (see `execute`).
argument-hint: "What can leave this context, and what needs main-thread judgment?"
scope: general
---
# Delegate

Keep the main thread clear for judgment, synthesis, and discussion. Delegate sustained independent implementation, research, and verification by default—give each child a sharp brief, clean context, and right-sized reasoning effort.

## Sizing: reasoning effort first

Lower reasoning on a frontier model usually beats higher reasoning on a weaker one at similar cost. **Default ceiling: `high`.** To change effort alone, set only `target.options`.

- **`low` (default for quick bounded children):** targeted reads, single-module edits, focused checks, straightforward tasks.
- **`medium`:** grinding execution, multi-file design, nuanced reviews, complex debugging, or work requiring taste.
- **`high`:** only when genuinely hard or deeply ambiguous. Rarely `xhigh`, never `max` or `ultrathink`.
- **No 1-child deputy layers.** Add a coordinator only when managing real parallelism—never to supervise one serial child.

## Briefs, counsel & handoffs

- **Settle seams upfront, grant autonomy underneath.** Line-by-line blueprints waste judgment and still miss edge cases, while fanning out without settled boundaries produces colliding slices. Before launching parallel writers on shared state, lifecycle, persistence, or cross-stack contracts, land the shared contract on a base commit and make five things unmistakable: (1) **Source of Truth** (single canonical owner), (2) **Identity Key** (exact unit of work/state), (3) **Durability & Stamper** (what persists before dispatch/stamping), (4) **Wire/Package Boundary** (generated schema; off-limits internals), and (5) **Deleted Owner** (what old path dies). If those five aren't crisp yet, run a cold reader on the seam before writing code. Cut disjoint worktrees from that exact base SHA; merge child branches cleanly—never cherry-pick.
- **Unbiased cold readers & real counsel.** A cold reader is a fresh thread with zero author history given only primary evidence (code, diff, contract) and a sharp question—never the conclusion you hope it confirms. Use one before briefing a messy seam, for required reviews (`AGENTS.md`, checking against the Seam Contract), or to redraw a stalled design. For contested architecture, gather sealed independent readings first, then trade concrete objections until positions converge or the split is sharp—reading another thread's log is not consulting it.
- **Freshness vs. follow-up:** Reuse a primed thread only for a narrow follow-up on the exact same terrain; start a fresh thread for every independent reading, new slice, or rebuild so stale assumptions don't compound.
- **Primary sources:** Ground research in official docs, specs, or locally cloned source, citing concrete paths/lines.
- **Reporting & session handoffs:** A child wakes its parent on completion—partial progress pings are noise. When handing a session across threads, emit a clean copyable block with only the goal, hard facts, active worktree path(s), repo scope, dated owner rulings, existing artifacts, exact pointers (paths, SHAs, ledger lines), first command, and open questions (no opinions, secrets redacted).

## This repo

- **Model routing:** Leave `target` out so children run on your own provider. Name another provider only for an outside opinion (cold read, review, contested design) or when the owner asks. Prefer frontier models at low/medium for non-trivial code and new seams; use smaller/cheaper models for bounded or mechanical work; ration Fable and state why in one line.
- **Missing OS/desktop capabilities** (`windows-desk` for Revit, WPF, MSI): dispatch the committed SHA via your environment's remote dispatcher or report the exit-5 `NEEDS` line (`execute`).
