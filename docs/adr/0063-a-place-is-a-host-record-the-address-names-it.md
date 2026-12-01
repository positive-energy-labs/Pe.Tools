# 0063: A Place is a host record; the address names it

Date: 2026-11-30, amended 2026-12-01 (rules 1, 5, 6 and 7: stored values, link spelling, window keys, no-document Places). Status: accepted. Supersedes rule 1's address sentence of [ADR 0062](0062-a-page-is-a-tool-its-document-is-in-its-address.md) ("Its Place is `/page?page=<slug>&target=<DocumentKey>`") and the shell ledger's 2026-11-22 ruling that a Place keeps fields per `DocumentKey`. Source: the owner's rulings of 2026-11-30 (`docs/features/shell/LEDGER.md`).

## Context

A Place's fields lived in two stores: the browser address (with per-history-entry memory) and the host's saved link, plus per-document remembered values ("parks"). Each review of the reconcile between them found a new way for the two to disagree, and Pea could change a Place only through a browser window that applied and acknowledged its patch.

## Decision

1. A Place is one host record: `{ id, route, document, work, fields, at }` (`ts/packages/agent-contracts/src/places.ts`). Each field is stored under its declared name as its value (JSON): a number is a number, a boolean a boolean, an enum its bare string, a structured value its object or array. A default is absent. No link text is stored.
2. The browser address names the shown Place (`?place=<id>`) with the window keys, `thread` and `fixture`. It is never compared with the record and never saved.
3. Every change is a host act that names a Place by id and carries no row: `open-place`, `patch-place {on, basis}`, `duplicate-place`, `retarget-place`, `close-place`. A patch made on one document is refused once the Place moved (`moved`); acts during a Save As are held and then run.
4. A link with fields is an opener: `open-place` shows the newest Place on its binding that holds every field the link names, or seeds a new Place with them. An opener never changes a Place that stands. A link with no fields shows any Place on its binding. A Page's link (`/page?page=<slug>&target=<key>`) is such an opener; the Page's Place stores `page` as a field and the document in its `document` column.
5. A move to another document resets the fields its route declares document-owned, for every route kind: a builtin's address row says `document: true`, and a Pod's admitted graph carries the same flag from the same declaration (its field's `target`). Nothing is remembered per document. Each field's value must be one its declared schema takes (`canonicalPlace`); an undeclared name is refused. A Place on no document holds no document-owned field.
6. A field change and a window-key move (`facing`, `desk`, `shell`, a recorded point) make no history entry: a window-key move replaces the entry, so Back and Forward switch Places only. Pea's `view.open` and `view.set` take and answer with values; they run these acts in the host, and a window showing the conversation follows to `?place=`.
7. A link spells each field by its type, and only at the link edge (an opener, Ctrl+L, `placeLink`/`openerOf`): a string or an enum as plain text, a number as its digits, a boolean as `true` or `false`, a structured value as JSON (`codecOf`, `ts/packages/agent-contracts/src/route-field.ts`). A field whose declaration names its own codec (`manyCodec`, `viewportCodec`, `listSearchCodec`, `sceneViewCodec`) keeps it. The generated address table takes the same per-type codecs, and its codegen refuses a field whose JSON projection would change its spelling. So `/pods?runs=pod` and `/settings?section=host` open as Places, and Ctrl+L gives them back.

## Consequences

- Copy link builds a sendable link from the record (`placeLink`); the address is never sent.
- Old Places files are set aside whole (no-legacy); there is no migration.
- A reload with an edit in flight may lose that edit.
- Pea works from any MCP client with no window open.
- Places have no owner: Pea in any conversation may change any Place, because Places are the shared world the person and Pea work in (owner, 2026-12-01).
- A `null` in a patch resets a field; no builtin field takes `null` as anything but its default (`route-address.test.ts` pins it).
- The host knows a Pod field's schema, not its owner's codec, so it reads a Pod's link by the field type's spelling. A Pod field that declares its own codec would need that codec carried through admission.
- Model: `ts/tools/kernel-tla/models/PlaceStore.tla`; acts (applied by the host, and by a `?fixture=` window for itself): `ts/packages/agent-contracts/src/place-acts.ts`; window: `ts/apps/web/src/shell/places-navigation.tsx`.
