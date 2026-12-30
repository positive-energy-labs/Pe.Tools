# Driving Pe.Tools

How a person or an agent uses the product on a real model to find out whether it works. Two readers: the owner's cold start, then the rules an agent driver adds. How to get a Revit, a page or a proof is in the `execute` skill. Project-specific cases (models, views, fan tags, measured seconds) never go in git; they live in the private `pe-drive-witnesses` pod.

## Owner cold start

1. **Serve the checkout.** From `ts` in the checkout you mean to drive: `vp run dev`. Open the web address it prints, or the dev tray's PWA.
2. **Get a Revit.** Usually: ask Pea to start it. From main you may instead start one with `pe-revit session start` yourself; `/open` is the third door.
3. **Open the model.** The owner usually drives the live project and never syncs it. That is the owner's call and the owner's risk; an agent never does it (see below).
4. **Check what you are on.** Today you cannot, from the product: nothing shows the checkout a dev build serves, and the document targeting has been hard to read since the Situation head went. Owed in `docs/features/design-system/LEDGER.md`; until then, know which checkout you ran `vp run dev` in and which document you opened.
5. **First read in each route.** OPEN: the minimum read-only observation per product that says first use worked before anything is staged.
6. **Stopping partway.** OPEN: what to leave running, what to close, and how to see whether Work stayed staged or a write landed.

## Agent drivers

Everything above, plus:

- **Never the owner's things.** Not the owner's Revit, dev server, ports or product home, and never the live project. Isolation is what high-volume driving needs, not a law: when the owner asks to watch, an agent may drive in the owner's Revit with a visible Chrome, saying so in its brief. Otherwise an agent drives a disposable copy in a Revit from `pe-revit session match`, which never takes one a person started and loads no other add-ins, with a Host and product home of its own (there is no CLI command to start that Host outside a proof; use a proof on `withRevit`).
- **Rows before driving.** A brief is a file in the run folder: rows, each with its fail condition written first, an estimate, a time box and a stop condition. Check that the case exists before driving it. Write each row as it finishes.
- **Off the happy path by habit**: second writes, double clicks, leaving mid-action, wrong inputs. A found defect seeds the next drive of its neighbours.
- **Pea in a person's words.** A prompt that names Pea's tools tests the prompt.
- **Watch, count, then compare.** Arm a page observer before the real click; count natively what should qualify, then match every offer on screen to that count; prove "nothing was sent" by reading the receiver before and after.
- **Shrink the case until it finishes** and stamp only what the small case covers; say when a substitute case was used; report the window and chat-pane width and the longest stretch with nothing changing on screen.
- **Reset cheaply.** Run `session match` again: it closes the copy without saving. Then open a new one. Keep the Revit.
- **Scale.** Driving scales with the change. No full pass of every journey and no installed drive unless the plan names a release. A missing drive does not hold a merge. The driver never runs tests.
