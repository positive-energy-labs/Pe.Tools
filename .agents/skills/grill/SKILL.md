---
name: grill
description: Interview the user until intent, boundaries, and tradeoffs are settled. Trigger on "grill me", "grill", "tastefully grill", "align", "confirm we're aligned", "am I confused", "restate your understanding", "stress-test my thinking", "push back", "help me decide", or before non-trivial work where key decisions are still open. Not for facts you can inspect directly.
finds: help me decide, push back, am I wrong, ask me questions, stress test, not sure what I want
argument-hint: "What idea or plan, and what is already settled?"
scope: core
---
# Grill

Decisions belong to the user; facts belong to you. Surface hidden assumptions, expose contradictions, and settle what actually matters before work compounds—never ask a question you could answer by inspecting.

## How to run it

- **Answer first.** If the user asked a question, answer it before asking yours.
- **Inspect in the same turn.** Look up observable facts immediately instead of turning lookups into questions.
- **Ask the whole current frontier inline at once.** Group every open decision whose prerequisites are settled into a short numbered list in chat (never a blocking question UI), each with your recommendation and what to inspect if relevant, so the user can reply quickly (`1. B, 2. yes`). Save dependent follow-ups for the next round.
- **Name fuzzy concepts.** Two words for one thing, or one word carrying two meanings, is an open question—pin it down early.
- **Stress-test before closing.** Test at least one concrete edge case against current reality. Surface contradictions with existing behavior or earlier answers instead of quietly absorbing them.
- **Read back and stop—or proceed on reversible defaults if unattended.** Briefly restate settled verdicts before acting, and stop once nothing material is silently assumed and the user confirms. If the user stepped away or asked you to work autonomously, take reversible defaults, record them clearly, and keep moving.

Format each question cleanly so it is easy to scan and answer:

- **Q1 — Title**: the question and concrete options.
  *Recommendation:* your pick and one-line why.
