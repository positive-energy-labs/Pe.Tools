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
- **`high`:** only when the problem is genuinely hard or deeply ambiguous. Never `xhigh`, `max`, or `ultrathink`.
- **No routine stance-table ceremony & no 1-child deputy layers.** Pick sensibly, note your pick in one line, and move. Only add a lead/coordinator layer when it manages real parallelism—never to supervise one serial child.

## Briefs, counsel & handoffs

- **Don't bias the reader.** Give research and review agents the question, primary evidence, and constraints—never the conclusion you hope they confirm.
- **Separate author from judge.** Send consequential reviews and checks to a fresh thread that did not write the code.
- **Real counsel means objections, not transcript reading.** For contested architecture or cross-thread alignment, gather sealed independent readings first, then relay each side's concrete objections back and forth until positions converge or the split is sharp. Reading another thread's log is not consulting it.
- **Parallelize disjoint seams.** Give each writing child its own worktree and disjoint file set, share settled contracts verbatim, and build shared bases/fixtures once. Never cherry-pick a child's work—merge cleanly.
- **One focused ask per follow-up.** Reuse a primed thread for follow-ups on the same terrain; start a fresh thread for independent readings or checks.
- **Primary sources for research.** Read official docs, specs, or locally cloned source; cite concrete paths/lines.
- **Handoffs (passing a session across threads):** Produce a copyable block with only the goal, hard facts, exact pointers (paths, SHAs, ledger lines), first command, and open questions—no opinions of your own, in the owner's voice when requested, and redact secrets.

## This repo

- **Model routing:**
  - **Sol** (`gpt-6.2-sol`, typically `medium`–`high` for heavy grinding, `low` for light reads): research, reviews, censuses, and grueling or frozen-shape execution. Never solo `muse`, UI, or open taste work—the brief supplies the shape. **Translate Sol's overly technical register into plain English before reporting to the owner or forwarding to another agent.**
  - **Opus** (`claude-opus-5-5`), **Neon** (`gemini-4-neon`), or **Muse Wonder Full** (`muse-wonder-full-1.0`): everyday taste, judgment, opinion, UI (prefer Opus for UI), and perspective zoom-outs. Use a second provider when you want a genuinely independent reading.
  - **Fable** (`claude-fable-5-2`): **rationed**—reserve for complex first scaffolds, high-taste UI, or cutting through deep ambiguity. Start at `low`/`medium` effort, prefer a fresh thread over an hour-idle one, justify each spend in one line, and confirm when the owner is present (never hang an unattended run).
  - **Cheaper tiers (Sonnet / Haiku / Terra):** optional when the parent knows the sweet spot (e.g., Claude spawning Sonnet for small bounded work, or Terra for pure table extraction). Never force a weak tier across providers—lower reasoning effort on a frontier model instead.
  - **Astra** is banned.
- Resolve exact model IDs from the live tool catalog. Check usage before large fan-outs with `python .agents/skills/execute/meter.py`.
- Dispatch subagents through T3 `delegate_task` (`mode: "async"` default; `mode: "wait"` only when blocking the current turn) and rely on completion wakes—never poll or post wait-log chatter (`execute`). For autonomous multi-role campaigns, use `crusade`.
