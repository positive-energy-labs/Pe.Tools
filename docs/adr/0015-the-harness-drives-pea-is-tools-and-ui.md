# 0015 — The harness drives; Pea is tools and UI

Date: 2026-10-01. Status: accepted; cutover completed in `47c37fb2`. Source: kaitpw, muse rounds 1 to 4 of 2026-10-01, over
[RESEARCH-t3code-harness-wrapping.md](../features/agent/RESEARCH-t3code-harness-wrapping.md).

## Context

Pea's loop was a Mastra `Agent` in `ts/packages/runtime/src/pea-runtime.ts`: it owned the thread,
assembled the prompt, called the model, ran the Revit tools, and kept observational memory. The
2026-09-26 muse kept that loop as the head and planned lab harnesses (Claude Code, Codex) as
hands behind one `delegate` tool. Three facts changed the shape:

1. A user must watch the agent work. With the harness as a hand, its steps are a nested card
   under Pea's turn. With the harness as the head, every step is the top-level stream.
2. T3 Code ships that split: the harness owns the loop and the model context, T3 owns a durable
   thread record, approvals, and plans. T3 never calls a model, does no compaction, and bills no
   inference. Users bring their own subscription.
3. kaitpw loosened the requirement for observational memory. The 20-dollar-plan context worry is
   met by Revit tool results coming back small, which is owed anyway.

## Decision

**The lab harness drives. Pea provides Revit tools and the chat UI.**

- [ADR 0040](0040-t3-is-the-agent-engine-on-a-flagged-track.md) supersedes the ACP adapter and local provider rules. T3 owns drivers and thread records.
- Pea's Revit tools reach the harness over the existing Pea MCP server, bound to the thread head.
- Harness tools run without approval cards ([ADR 0036](0036-harness-tools-are-ungated.md)).
- The Mastra agent, `peaModelAllowlist`, `resolveEndpointModel`, and observational memory are
  deleted.

## Consequences

- Pea writes no inference code and bills no inference. Identity (Clerk, later) gates product
  features such as Pods sharing and cloud, never model calls.
- Context management is the harness's. Large Revit tool outputs are a Pea defect to fix at the
  tool, not something a memory layer hides.
- A thread cannot change harness. Handoff between harnesses is a new thread, as in T3.
- The ACP child spike of 2026-09-26 (a Claude child reaching Pea tools, following the thread head)
  is the first proof of this shape, not of the `delegate` tool it was built for.
