---
name: delegate
description: Route work to subagents with right-sized models and reasoning effort, clean briefs, and low ceremony. Trigger on "delegate", "fan out", "subagents", "swarm", "send off some agents", "fresh context", "research this", "you stay the orchestrator", "conserve limits", or before any multi-agent fan-out. Not for unattended multi-role campaigns (see `crusade`) or tool mechanics (see `execute`).
argument-hint: "What can leave this context, and what needs main-thread judgment?"
scope: general
---
# Delegate

Keep the main thread clear for judgment, synthesis, and discussion. Delegate sustained independent implementation, research, and verification by default—give each child a sharp brief, clean context, and right-sized reasoning effort.

## Sizing: reasoning effort first

Lower reasoning on a strong model usually beats higher reasoning on a weaker model at similar cost, and avoids cross-provider guesswork.

- **`low` (default for bounded children):** targeted reads, single-module edits, focused checks, mechanical sweeps, straightforward implementations with a clear brief.
- **`medium`:** multi-file design, nuanced reviews, complex debugging, or work requiring real taste.
- **`high`:** only when the problem is genuinely hard or deeply ambiguous.
- **No routine stance-table ceremony.** Pick sensibly, note your pick in one line, and move. Pause for user confirmation only when spending a rationed tier, launching a large fan-out, or when a usage meter is hot.

## Briefs & reviews

- **Don't bias the reader.** Give research and review agents the question, primary evidence, and constraints—never the conclusion you hope they confirm.
- **Separate author from judge.** Send consequential reviews and checks to a fresh thread that did not write the code.
- **Parallelize disjoint seams.** Give each writing child its own worktree and disjoint file set, share settled contracts verbatim, and build shared bases/fixtures once. Never cherry-pick a child's work—merge cleanly.
- **One focused ask per follow-up.** Reuse a primed thread for follow-ups on the same terrain; start a fresh thread for independent readings or checks.
- **Primary sources for research.** Read official docs, specs, or locally cloned source; cite concrete paths/lines.
- **Handoffs (when passing a baton across sessions):** Carry only the goal, hard facts, exact pointers (paths, SHAs, ledger lines), first command, and open questions—no memoirs or softened bad news, and redact secrets.

## This repo

- **Model routing:**
  - **Sol** (`gpt-6.2-sol`): research, reviews, censuses, and grueling or frozen-shape execution. Never solo `muse`, UI, or open taste work—the brief supplies the shape. Summarize Sol's output in your own plain words before forwarding it to another agent.
  - **Opus** (`claude-opus-5-5`) or **Neon** (`gemini-4-neon`): everyday taste, judgment, UI, and planning. Use the other provider when you want a genuinely independent second reading.
  - **Fable** (`claude-fable-5-2`): **rationed**—reserve for complex first scaffolds, high-taste UI, or cutting through deep ambiguity. Start at `low`/`medium` effort, prefer a fresh thread over an hour-idle one, and **confirm with the user before spending Fable**.
  - **Cheaper tiers (Sonnet / Haiku / Terra):** optional when the parent knows the sweet spot (e.g., Claude spawning Sonnet for small bounded work, or Terra for pure table extraction). Never force a weak tier across providers—lower reasoning effort on a frontier model instead.
  - **Astra** is banned.
- Resolve exact model IDs from the live tool catalog. Check usage before large fan-outs with `python .agents/skills/execute/meter.py`.
- `execute` names which delegation tool runs waited vs. background work. For autonomous multi-role campaigns, use `crusade`.
