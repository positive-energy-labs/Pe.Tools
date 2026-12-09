---
name: delegate
description: Route work to subagents with right-sized models and reasoning effort, clean briefs, counsel rounds, and session handoffs. Trigger on "delegate", "fan out", "subagents", "swarm", "send off some agents", "fresh context", "research this", "you stay the orchestrator", "conserve limits", "handoff", "hand off", or before any multi-agent fan-out. Not for unattended multi-role campaigns (see `crusade`) or tool mechanics (see `execute`).
argument-hint: "What can leave this context, and what needs main-thread judgment?"
scope: general
---
# Delegate

Keep the main thread clear for judgment, synthesis, and discussion. Delegate sustained independent implementation, research, and verification by default—give each child a sharp brief, clean context, and right-sized reasoning effort.

## Sizing: reasoning effort first

Lower reasoning on a strong model usually beats higher reasoning on a weaker model at similar cost, and avoids cross-provider guesswork. **Hard ceiling: never above `high`.**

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
- **Handoffs (passing a session across threads):** Produce a copyable block with only the goal, hard facts, **active worktree path(s), repo scope, latest dated owner rulings, existing artifacts**, exact pointers (paths, SHAs, ledger lines), first command, and open questions—no opinions of your own, in the owner's voice when requested, and redact secrets.
- **Handoffs (delegate reporting back to parent):** A subagent started as a child will wake the parent with a closing response. Rely on this as the primary communication channel raather than sending messages. A partial progress update or a report send before ending generation is noise.

## This repo

- **Model routing:**
  - **Neon** (`gemini-4-neon`), **Opus** (`claude-opus-5-5`), or **Muse Wonder Full** (`muse-wonder-full-1.0`): everyday taste, everyday writing, judgment, opinion, and UI (prefer Opus for UI). Use a second provider when you want a genuinely independent reading. 
  - **Fable** (`claude-fable-5-2`): **rationed**—reserve for complex first scaffolds, high-taste UI, perspective zoom outs, or cutting through deep ambiguity. Start at `low`/`medium` effort, prefer a fresh thread over an hour-idle one, justify each spend in one line, and confirm when the owner is present (never hang an unattended run).
  -  **Neon xhigh** (not rationed): execellent at zomming out, doubting the premise, and identifying root cause. Also good at conducting the scientific method and avoiding confounded signal. 
  - **Sol** (`gpt-6.2-sol`, typically `medium`–`high` for heavy grinding, `low` for light reads): research, runtime driving, merge/integration, censuses, grueling or frozen-shape execution. Never solo `muse`, UI, more than one review, or open taste work—the brief supplies the shape. **Translate Sol's overly technical register into plain English before reporting to the owner or forwarding to another agent.** 
    - For better and worse, OpenAI models lack restraint and big picture common sense. Harness this wisely, but  **Astra** is banned bc its cost outweighs the useful sweetspot. 
- At minimum, 1/4 of inference must be a provider that is not you. (2026-12-8) $200/mo Anthropic and Antigravity subscriptions. Codex $200/mo and Muse Code $50/mo expire around December 24.
- Resolve exact model IDs from the live tool catalog. Check usage before large fan-outs with `python .agents/skills/execute/meter.py`. Assume codex has usage credits the meter hides. 
- Dispatch subagents through T3 `delegate_task` (`mode: "async"` default; `mode: "wait"` only when blocking the current turn) and rely on completion wakes—never poll or post wait-log chatter (`execute`). For autonomous multi-role campaigns, use `crusade`.
- **Cross-OS delegation (T3 Linked Environments):** Work that needs the other machine (Revit tests, `tools/acceptance.py` drives, WPF, MSI packaging, Windows foreground/DPI on the Windows desk; worktree fan-outs and suites on the Linux workbench) crosses by pushed commit plus a `delegate_task` subagent there (`target.environmentId`). The subagent makes its own sibling worktree when it writes code, because T3 rejects `isolation: "worktree"` on another machine. `execute` → "Crossing machines" holds the brief lines. Start a top-level worktree thread only when the owner wants to watch or drive the work in T3.
