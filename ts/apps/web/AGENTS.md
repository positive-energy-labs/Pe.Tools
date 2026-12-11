# @pe/web

Web's primary purposes are 1. chat UI for pea and 2. make a better web UI.

## Before you write UI

Read `docs/features/design-system/NORMALIZATION.md` — it names who owns which value, the authoring
decision flow (`Press` vs `Verb` vs link, `title` vs `HelpTip`, type tier × face × case, seam vs
reference vs void), and the enforcement commands. `docs/design/SURFACE-PHILOSOPHY.md` says what a
surface is for. `/design-system` is the executable law; a position that can render lives there.

The UI base is `@pe/ui` ([ADR 0070](../../../docs/adr/0070-hybrid-tactile-ui-base.md)). Its
[ground](../../packages/ui/src/ground/ground.css) owns the type, color, and spacing values. Use
`data-tone` for meaning and the component's state props for selection and focus. Product code
owns layout and host readings. Keep actions with multiple input paths on one named command
(`commands` and `useKeys` in `@pe/ui/write`).

[Ground tests](../../packages/ui/tests/ground.test.ts) check token authorship. Browser journeys
check hover, focus, placement, and legibility. Follow the `execute` skill for proof.
