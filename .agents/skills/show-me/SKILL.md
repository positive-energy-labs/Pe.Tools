---
name: show-me
description: Explain a system, tradeoff, or concept visually—or coach the user until they own it. Trigger on "show me", "diagram this", "visualize", "walk me through", "help me understand", "teach me", "I want to learn", "explain how X works", or when prose alone would be dense or ambiguous.
argument-hint: "What topic, and do you want a quick visual map or hands-on teaching?"
scope: core
---
# Show Me

Make the shape of the thing visible. A small, accurate visual beside a sharp explanation beats a wall of prose—and when the user wants to own a concept, build their mental model instead of just handing over an answer.

## Show (default — align and clarify)

- **Pick the smallest view that settles the point.** Skip preamble and avoid dumping multiple redundant views. Match the form to the question:
  - Logic or algorithm → compact pseudocode
  - Control flow, data flow, or state transitions → concise diagram or call tree
  - Structure or ownership → shallow hierarchy/tree with one-line notes
  - Proposed change to an existing shape → inline diff of the structure
  - Layout, rich comparison, or multi-state interaction → focused interactive HTML/Page (using the host's visual surface)
- **Focus on physical shape.** Highlight boundaries, ownership, how identity or data travels end to end, and what persists where.
- **Verify what you draw.** Visuals are trusted faster than prose—never draw a connection, boundary, or state you have not checked against reality.
- **Keep the reply self-sufficient.** Put the takeaway and any decision needed right beside the visual in plain text so nothing depends solely on a rendered graphic.

## Teach (when the user wants to learn and own it)

- **Anchor to use.** If the goal is unclear, ask what they want to do with the concept and teach toward that use.
- **Deliver the load-bearing 20%.** Give one concrete, primary-source-grounded example beside a crisp explanation—short beats exhaustive.
- **Build ownership, not dependence.** When the user asked to work through it, hold back the final answer, coach their reasoning, and check transfer on their own case rather than recall.
- **For failures, explain in order:** observable symptom → why it happened → technical cause → evidence.
