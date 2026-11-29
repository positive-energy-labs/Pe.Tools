---
name: house
description: Visual and behavioral taste for Pe.Tools UI surfaces—the judgment code cannot enforce. Trigger on "house", "house style", "our look", "how should this look", "does this fit", "style this", "restyle", "on brand", "make it look right", or before editing user-facing UI. Not a component catalog (check the swatch route) and not for exploring product shape (`protoui`).
argument-hint: "What surface, and what is it for?"
scope: general
---
# House

Design like an instrument someone steers by when accuracy matters. Remove clutter by cutting ink, never by hiding hazards or precision.

## Referents

- **Look like:** a nautical chart, a railway timetable, a cockpit gauge, a ledger page, a slide rule.
- **Never look like:** a dashboard of cards, a marketing page, a badge wall, a wizard, or a reassuring dial.

## Ten taste rules

1. **One mark, one meaning.** A mark drawn two ways is two marks; a slot carrying two meanings silently misleads.
2. **Never show a confident wrong number.** An awkward honest number beats a tidy lie—people act on the number.
3. **Dense and immediately scannable.** A newcomer should read *what this is, what state it's in, what each action does, and why anything is disabled* in seconds without hovering. Tooltips add depth; they never rescue an unclear screen.
4. **One route, one subject.** A different subject noun gets its own route linked via deep link. Detail, reconciliation, and space are modes of the primary table/view—entered cleanly and exited with `Esc`.
5. **Color is a semantic claim.** Spend hue only where meaning changes. Selection, focus, and hover are fills, not hues. Reserve one hue exclusively for "the world disagrees."
6. **Typography carries meaning.** Mono is machine-measured; bold is unsaved local state. Stick to the fixed size scale—never invent a one-off size.
7. **Frame only what carries state.** Boxes and borders signal interactive/machine-operated state; plain content sits directly on the background.
8. **Distinguish real from synthetic.** Measured vs. estimated, fresh vs. stale, live vs. fixture, real vs. stand-in—each pair needs distinct visual marks, and stand-ins name what replaces them.
9. **Empty is a state, not a blank.** Distinguish "nothing in scope" from "filtered to nothing" and give each a clear exit.
10. **Reuse or extend the component library.** Check the swatch route before drawing. Author in order: (1) use an existing primitive, (2) extend the library with a specimen in the same commit, (3) only then write call-site layout (position/size—never one-off strokes, fills, or font sizes).
