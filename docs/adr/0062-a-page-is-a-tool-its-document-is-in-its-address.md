# 0062: A Page is a tool; its document is in its address

Date: 2026-11-30. Status: accepted. Supersedes [ADR 0043](0043-a-persons-pin-consents-to-writes-on-its-document.md), rule 8 of [ADR 0017](0017-caller-identity-and-the-head-grant.md), and the pinned-Page sentence of [ADR 0044](0044-a-script-run-is-fenced-to-its-target-document.md). Source: the owner's rulings of 2026-11-29 and 2026-11-30 on the muse spike `muse/pages-as-tools` (`3c89b09d`).

## Context

A Page's document was host state, not part of the Page. It came from a `binding.json`: either a thread, which followed that thread's head, or a person's pin from the bind chip, which consented to writes (ADR 0043). So a Page could change documents while it ran, and two Places of one Page could not show two documents. A Page also needed its own consent machinery: the person-pin basis, the thread-slot grant, the agent-pin acquisition, the `human-or-page` principal and the `page.unbound` refusal. Every other tool already carried its document in its address (ADR 0060).

The muse spike also found that Pages were served on the app's own origin. A Page fetch sent with `referrer: "/"` carried the person's cookie and was minted `human`. With held acts as the only remaining gate, a Page could then release one.

## Decision

1. **A Page is a tool.** Its Place is `/page?page=<slug>&target=<DocumentKey>`. It frames `/pages/<slug>/?target=…` and starts on the document it opens on. It never follows a thread. A new target reloads the frame. Two Places of one Page with different targets are two tools.
2. **Every request names its document.** `pe.js` sends the address's `target` on every door. An act also carries `expectedDocument`, the fence it read (ADR 0060), or it is refused `stale-fence`. With no target, the request goes to the host.
3. **A Page is admitted as Pea is.** Its scope is the permission. Only the held acts of ADR 0038/0052 stay held. `page.use-page-door` stays, so a `page` principal is minted only from a Page's own path, which keeps provenance. Deleted: `binding.json`, the bind chip and `/bind`, person-pin consent, the thread-slot grant, agent-pin acquisition, `human-or-page`, `page.unbound`, `page.binding-not-yours`, `page.target` and `page.bind`.
4. **A Page declares its need.** `<meta name="pe-needs" content="none|document|project|family">`. A Page that declares nothing needs nothing. An unknown value reads as `document`. The need rides the Page's `pe_find` row as `pageNeeds`.
5. **The opener fills the document.** Whoever opens a Page with no target records into its Place the sole open document its declared need accepts (`soleOpening`); a Page that needs none opens on none, and with none or several that fit, the person picks. Every opener calls that one rule: the host's redirect of a plain navigation, the desk's plus, a workbench link and Pea's open. A Page never borrows the window's document. The host keeps no sole-document record. One carve-out (owner, 2026-11-30: "anything that lives in the revit gui should follow active"): a Page hosted in Revit's own GUI, in a ribbon strip or the dockable pane, follows Revit's active document, because an act landing on the other open document there is "extremely unintuitive and dangerous". The native host does it by re-opening that view's Page at `?target=<new key>`, which mints a new load; nothing in a Page or its doors follows on its own. Pages in the app (the browser and web shell) keep the never-follow rule.
6. **One log per Page, stamped per document.** Each event row carries `document`: the Place's target, or null.
7. **A Page is never the person.** Every Page document is served with CSP `sandbox` and without `allow-same-origin`, so it has an opaque origin and sends no cookie. The host never mints `human` from `Origin: null`. A sandboxed document's own requests carry no Referer and no cookie in Chromium, so the host names the Page by a load it mints when it serves each Page document (a plain record of Page, target, issue time and lifetime) and writes into that document alone. An opaque request is the Page its live load names, or no one; without a load it is refused, except a plain read of a Page's static file. A load never reaches another Page's routes. The load also binds the document: a Page's doors work on the document its load names, never one its request names, and a Page naming another is refused (`page.other-document`); a retarget reloads the frame, which mints a new load. A Page's event stream closes when its load expires. A person, Pea or a paired device names its document per call, in `?target=`. A framed Page reports a refusal to its frame with `postMessage({pe: "page", kind: "refusal", …})`, and the app shows it.
8. **`view.open` takes a target and a subject.** For a builtin, the subject is its lease patch, so the open link lands on both in one step.

## Consequences

- Old person-pin receipts and `binding.json` files are dropped. There is no migration.
- A Page cannot share the app's storage or cookies. Its state lives behind its host doors.
- A paired MCP device names its target on every call and is admitted as Pea is, at a Page door too (owner ruling 4). That replaces main's interim read-only rule from the dissolved thread grant (`d7d0b131`).
- Moving a Page Place from one document to another is the generic tool move, not a Page feature.
- Proof is in `page-target.test.ts`, `page-person.test.ts` and `page-person.browser.test.ts` (each run red before its fix; the browser test records the headers that reach the host), `route-view-store.test.ts` and `page/mount.test.tsx`.
- A host restart ends every load, so an open Page must reload. A real Revit write through a Page is recorded in the pages ledger.
