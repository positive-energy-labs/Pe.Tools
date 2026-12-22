# 0062. A Page names its document in its address

Accepted 2026-11-30. [ADR 0068](0068-post-foundation-refinements.md) supersedes implicit selection. [ADR 0077](0077-shared-capabilities-after-admission.md) supersedes the load, proxy and origin rules.

## Context

Thread bindings could change a running Page’s document and prevented two Places from showing different documents.

## Decision

1. **A Page is a tool.** The sendable link opens a Place, and the standing address is `/page?place=<id>` ([ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md)). It frames `/pages/<slug>/?target=…` and starts on the document it opens on. It never follows a thread. A new target reloads the frame. Two Places of one Page with different targets are two tools.
2. `pe.js` reads `?target=<docKey>` and sends the target on document calls. Capture the opening with `await pe.documentAct()` before preparing inputs. Pass that `expectedDocument` with the edit.
3. A Page uses the same host endpoints as built-in tools. `x-pe-page` names its slug for attribution.
4. **A Page declares its need.** `<meta name="pe-needs" content="none|document|project|family">`. A Page that declares nothing needs nothing. An unknown value reads as `document`. The need rides the Page's `pe_find` row as `pageNeeds`.
5. Select the target explicitly. In Revit, the strip and pane follow the active document in their session. Pass `surface` and `session` directly.
6. **One log per Page, stamped per document.** Each event row carries `document`: the Place's target, or null.
7. A Page runs on the app origin and can access shared storage. Verify the frame source and window origin on focus return.
8. **`view.open` takes a target and a subject.** For a builtin, the subject is its lease patch, so the open link lands on both in one step.

## Consequences

- Moving a Page Place from one document to another is the generic tool move, not a Page feature.
