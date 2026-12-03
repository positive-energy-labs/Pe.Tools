---
name: show-me
description: Explain a system, tradeoff, or concept visually—or coach the user until they own it. Trigger on "show me", "diagram this", "visualize", "walk me through", "help me understand", "teach me", "I want to learn", "explain how X works", or when an answer is spatial, relational, combinatorial, or dense in prose.
argument-hint: "What topic, and do you want a visual map/board or hands-on teaching?"
scope: core
---
# Show Me

Make the shape of the thing visible. Engineering problems are spatial, relational, and combinatorial—words alone are a weak substrate for seeing them at a glance. And when the user wants to own a concept, build their mental model instead of just handing over an answer.

## Show (default — align and clarify)

- **Default to a visual whenever complexity has 2+ axes.** Mappings, option matrices, physical geometry, before/after specs, control/data flow, and multi-way tradeoffs belong in a visual first—not a 400-word prose wall.
- **Evolve one living visual instead of spawning throwaway snapshots.** On multi-turn design, audit, or build work, invest upfront in one living board/Page and update it in place as geometry, specs, and decisions change. Keeping one shared source of truth stops decisions from drifting and keeps built-vs-planned state obvious at a glance.
- **Pick the smallest view that settles the point.** Skip preamble and avoid redundant views:
  - Logic or algorithm → compact pseudocode
  - Control flow, data flow, or state transitions → concise inline diagram or call tree in the reply (a Mermaid block where the chat renders one). Name states and arrows in the reader's words ("Paying", "you press play"), never variable or action names; keep to about 20 arrows; mark the states that break a rule and the path that reaches them
  - Structure or ownership → shallow hierarchy/tree with one-line notes
  - Proposed change to an existing shape → inline diff of the structure
  - Spatial geometry, multi-axis comparisons, or living project state → focused HTML/Page (using the host's visual surface)
- **Focus on physical shape.** Systems—whether code or physical assemblies—are as mechanical as a clock. Highlight boundaries, ownership, how identity or data travels end to end, and what persists where.
- **Let the visual carry the detail—no double-dump.** When a visual or Page holds the tables, layout, or breakdown, keep chat to a **2–5 line caption**: what changed, the headline takeaway, and the specific decisions waiting on the user. Never transcribe the visual back into prose.
- **Verify what you draw.** Visuals are trusted faster than prose—never draw a connection, dimension, or state you have not checked against reality.

## Teach (when the user wants to learn and own it)

- **Anchor to use.** If the goal is unclear, ask what they want to do with the concept and teach toward that use.
- **Deliver the load-bearing 20%.** Give one concrete, primary-source-grounded example beside a crisp explanation—short beats exhaustive.
- **Build ownership, not dependence.** When the user asked to work through it, hold back the final answer, coach their reasoning, and check transfer on their own case rather than recall.
- **For failures, explain in order:** observable symptom → why it happened → technical cause → evidence.
