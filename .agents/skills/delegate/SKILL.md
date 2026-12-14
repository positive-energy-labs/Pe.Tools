---
name: delegate
description: Route work to subagents with right-sized models and reasoning effort, clean briefs, counsel rounds, and session handoffs. Trigger on "delegate", "fan out", "subagents", "swarm", "send off some agents", "fresh context", "research this", "you stay the orchestrator", "conserve limits", "handoff", "hand off", or before any multi-agent fan-out. Not for unattended multi-role campaigns (see `crusade`) or tool mechanics (see `execute`).
argument-hint: "What can leave this context, and what needs main-thread judgment?"
scope: general
---
# Delegate

Keep the main thread clear for judgment, synthesis, and discussion. Delegate sustained independent implementation, research, and verification by default—give each child a sharp brief, clean context, and right-sized reasoning effort.

## Sizing: reasoning effort first

Lower reasoning on a strong model usually beats higher reasoning on a weaker model at similar cost, and avoids cross-provider guesswork. **Default ceiling: `high`.**

- **`low` (default for quick bounded children):** targeted reads, single-module edits, focused checks, straightforward tasks with a clear brief.
- **`medium`:** grinding execution, multi-file design, nuanced reviews, complex debugging, or work requiring real taste.
- **`high`:** only when the problem is genuinely hard or deeply ambiguous. Rarely `xhigh`, never `max` or `ultrathink`.
- **No routine stance-table ceremony & no 1-child deputy layers.** Pick sensibly, note your pick in one line, and move. Only add a lead/coordinator layer when it manages real parallelism—never to supervise one serial child.

## Briefs, counsel & handoffs

- **Don't bias the reader.** Give research and review agents the question, primary evidence, and constraints—never the conclusion you hope they confirm.
- **Cold readers as a first-class tool.** A cold reader is a fresh thread with zero author history, given only primary artifacts (code, diff, contract) and a sharp question (prefer a second model family for architectural shape). Use cold readers at 3 high-leverage spots: (1) **pre-code seam smelling** on messy areas before briefing writers, (2) **pre-merge review ONLY for the High-Stakes Triad** (public contracts, data-loss/custody paths, installed/update surfaces), and (3) **loop-breaker zoom-outs**. Do not erect per-branch pre-merge review gates on routine code—let trailing review or a standing `purger` handle merged tips.
- **Preempt structural smells with a 5-Line Seam Contract (never line-by-line blueprints).** For briefs touching state, lifecycle, persistence, or cross-stack contracts, settle 5 invariants in ~60–100 words: (1) **Source of Truth** (single canonical owner), (2) **Identity Key** (exact unit of work/state), (3) **Effect Stamper & Durability** (what persists before dispatch/stamping and how uncertainty surfaces), (4) **Wire/Package Boundary** (single generated schema; off-limits internals), (5) **Deleted Owner** (old check/fallback that dies). If you cannot write those 5 lines in 2 minutes, run a 10-minute pre-code cold smeller before writing code.
- **Structural Smell Lens & 2-strike loop-breaker.** Instruct reviewers to classify every actionable finding as `LOCAL FIX` or `STRUCTURAL SMELL` (never hold on style/nits) against 4 questions: (1) duplicate Source of Truth?, (2) premature/dishonest Effect Stamper or durability gap?, (3) Identity Key coarser than the unit of work?, (4) Boundary Coupling to private internals or hand-rolled wire shapes? Fix trivial findings yourself; bounded `LOCAL FIX`es land once green without spawning Round 2. After **2 structural holds on one seam**, stop patching—freeze the branch and send `base` + symptom classes (withholding the tangled diff) to a zoomed-out cold reader (Opus/Neon) to redraw the 5-line contract. Hard ceiling: 3 review rounds per branch without an owner ruling.
- **Real counsel means objections, not transcript reading.** For contested architecture or cross-thread alignment, gather sealed independent readings first, then relay each side's concrete objections back and forth until positions converge or the split is sharp. Reading another thread's log is not consulting it.
- **Parallel-first DAG launch with contract-first forking.** On any multi-part request, map disjoint leaves upfront and launch all unblocked worktrees in the same turn. Land any shared contract (types, schema, or 5-Line Seam Contract) on a base commit first, cut every writer's worktree from that exact SHA with a disjoint file set, and share settled contracts verbatim. Never cherry-pick a child's work—merge cleanly.
- **One focused ask per follow-up.** Reuse a primed thread for follow-ups on the same terrain; start a fresh thread for independent readings or checks.
- **Primary sources for research.** Read official docs, specs, or locally cloned source; cite concrete paths/lines.
- **Handoffs (delegate reporting back to parent):** A subagent started as a child will wake the parent with a closing response. Rely on this as the primary communication channel rather than sending messages. A partial progress update or a report send before ending generation is noise.
- **Handoffs (passing a session across threads):** Produce a copyable block with only the goal, hard facts, **active worktree path(s), repo scope, latest dated owner rulings, existing artifacts**, exact pointers (paths, SHAs, ledger lines), first command, and open questions—no opinions of your own, in the owner's voice when requested, and redact secrets.

## This repo

- **Model routing:** Default to your own provider's frontier model for everyday implementation, reviews, and research; reach across providers deliberately for diversity of thought (cold reviews, adversarial checks, contested design) or where another model's strength clearly fits better:
  - **Everyday workhorses — Opus** (`claude-opus-5-5`) **& Neon** (`gemini-4-neon`): implementation, research, reviews, writing, and judgment. Prefer **Opus** for UI and taste; prefer **Neon** (up to `xhigh`, the rare exception to the ceiling) for zooming out, root cause, and scientific-method debugging.
  - **Heavyweights — Fable** (`claude-fable-5-2`) **& Astra** (`gpt-6.3-astra`): complex first scaffolds, hard architecture, high-taste UI, or cutting through deep ambiguity—and `gpt-6.3-astra` at `low`/`medium` is a Codex parent's default for real code (lower effort on Astra beats Sol). **Fable is rationed:** start at `low`/`medium`, prefer fresh threads over hour-idle ones, justify each spend in one line, and confirm when the owner is present (never hang an unattended run).
  - **Thoughtless / mechanical work — Sol** (`gpt-6.2-sol`, `low`–`medium`): cheap legwork—censuses, inventories, log/history mining, mechanical checks, and scripted drives. **Not for non-trivial code, architectural/taste reviews, `muse`, or UI.** Translate Sol's overly technical register into plain English before reporting to the owner or forwarding to another agent.
  - **Cheaper tiers (Sonnet / Haiku / Terra):** optional when the parent knows the sweet spot (e.g., Claude spawning Sonnet for small bounded edits, or Terra for pure table extraction). Never force a weak tier across providers—lower reasoning effort on a frontier model instead.
- Resolve exact model IDs from the live tool catalog.
- Dispatch subagents through T3 `delegate_task` (`mode: "async"` default; `mode: "wait"` only when blocking the current turn) and rely on completion wakes—never poll or post wait-log chatter (`execute`). For autonomous multi-role campaigns, use `crusade`.
- **OS and desktop capabilities this host lacks** (`windows-desk` for Revit, WPF, MSI): hand off the committed SHA through your environment's remote dispatcher, or report the exit-5 `NEEDS` line (`execute`).
