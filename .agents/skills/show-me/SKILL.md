---
name: show-me
description: Explain a system, tradeoff, or concept visually—or coach the user until they own it. Trigger on "show me", "diagram this", "visualize", "walk me through", "help me understand", "teach me", "I want to learn", "explain how X works", or when an answer is spatial, relational, combinatorial, or dense in prose.
finds: show me, explain, walk me through, how does this work, teach me, visualize
argument-hint: "What topic, and do you want a visual map/board or hands-on teaching?"
scope: core
---
# Show Me

Make the shape of the thing visible. Engineering problems are spatial, relational, and combinatorial—words alone are a weak substrate for seeing them at a glance. And when the user wants to own a concept, build their mental model instead of just handing over an answer.

## Show (default — align and clarify)

- **Default to a visual whenever complexity has 2+ axes.** Mappings, option matrices, physical geometry, before/after specs, control/data flow, and multi-way tradeoffs belong in a visual first—not a 400-word prose wall.
- **Encode real structure—never prose cards.** Do not wrap prose paragraphs in HTML card grids, tabbed text walls, or horizontal side-by-side layouts that are not true 1-to-1 comparisons (linear chat is easier to parse than cards for prose). Encode meaning with drawn edges/flows, 2D tradeoff plots, stacked quantitative bars, file-tree size/coupling bars, or paired state crops.
- **Keep a living visual when the person will return to it.** Update one board or Page in place as geometry, specs, and decisions change.
- **Pick the smallest view that settles the point.** Skip preamble and avoid redundant views:
  - Logic or algorithm → compact pseudocode
  - Control flow, data flow, or state transitions → fenced `mermaid` blocks in chat (T3 renders them natively), inline `<svg>` in a Page, or a compact monospace flow tree (never external CDN scripts). Name states and arrows in the reader's words ("Paying", "you press play"), never variable or action names; keep to about 20 arrows; mark the states that break a rule and the path that reaches them
  - Structure or ownership → shallow hierarchy/tree with one-line notes
  - Proposed change to an existing shape → inline diff of the structure
  - Spatial geometry or multi-axis comparisons → real `<svg>` diagrams, schematics, or flat comparison tables (never card grids, tabs, or accordions). In Pea, publish a scratch Page with `pe_do({kind: "page", slug, title, html})` (or snapshot a Pod Page with `capture_page`) and embed the returned PNG inline as `![Title](<capturePath>)` with `[Open Title](<openPath>)` so clicking opens the live Page in Pe's Desk pane. Load `/pages/revit.css` + `/pages/revit.js` (`rv.render` / `rv.compare`) only for desktop UI facsimiles (dialogs, Properties Palettes, ribbons, task dialogs—not architectural floor plans).
- **Focus on physical shape.** Systems—whether code or physical assemblies—are as mechanical as a clock. Highlight boundaries, ownership, how identity or data travels end to end, and what persists where.
- **Let the visual carry the detail—no double-dump.** When a visual or Page holds the tables, layout, or breakdown, keep chat to a **2–5 line caption**: what changed, the headline takeaway, and the specific decisions waiting on the user. Never transcribe the visual back into prose.
- **Verify what you draw.** Visuals are trusted faster than prose—never draw a connection, dimension, or state you have not checked against reality.

## Teach (when the user wants to learn and own it)

- **Anchor to use.** If the goal is unclear, ask what they want to do with the concept and teach toward that use.
- **Deliver the load-bearing 20%.** Give one concrete, primary-source-grounded example beside a crisp explanation—short beats exhaustive.
- **Build ownership, not dependence.** When the user asked to work through it, hold back the final answer, coach their reasoning, and check transfer on their own case rather than recall.
- **For failures, explain in order:** observable symptom → why it happened → technical cause → evidence.
