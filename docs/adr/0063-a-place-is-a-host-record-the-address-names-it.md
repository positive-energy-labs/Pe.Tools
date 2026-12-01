# 0063: A Place is a host record; the address names it

Date: 2026-11-30. Status: accepted. Supersedes rule 1's address sentence of [ADR 0062](0062-a-page-is-a-tool-its-document-is-in-its-address.md) ("Its Place is `/page?page=<slug>&target=<DocumentKey>`") and the shell ledger's 2026-11-22 ruling that a Place keeps fields per `DocumentKey`. Source: the owner's rulings of 2026-11-30 (`docs/features/shell/LEDGER.md`).

## Context

A Place's fields lived in two stores: the browser address (with per-history-entry memory) and the host's saved link, plus per-document remembered values ("parks"). Each review of the reconcile between them found a new way for the two to disagree, and Pea could change a Place only through a browser window that applied and acknowledged its patch.

## Decision

1. A Place is one host record: `{ id, route, document, work, fields, at }` (`ts/packages/agent-contracts/src/places.ts`). Each field is stored under its declared name in the text its codec writes; a default is absent. No link string is stored.
2. The browser address names the shown Place (`?place=<id>`) with the window keys, `thread` and `fixture`. It is never compared with the record and never saved.
3. Every change is a host act that names a Place by id and carries no row: `open-place`, `patch-place {on, basis}`, `duplicate-place`, `retarget-place`, `close-place`. A patch made on one document is refused once the Place moved (`moved`); acts during a Save As are held and then run.
4. A link with fields is an opener: `open-place` shows the newest Place on its binding that holds every field the link names, or seeds a new Place with them. An opener never changes a Place that stands. A link with no fields shows any Place on its binding. A Page's link (`/page?page=<slug>&target=<key>`) is such an opener; the Page's Place stores `page` as a field and the document in its `document` column.
5. A move to another document resets the fields its route declares document-owned (`document: true`). Nothing is remembered per document. Each field's text must decode by its declaration; an undeclared name is refused.
6. A field change makes no history entry. Pea's `view.open` and `view.set` run these acts in the host and answer; a window showing the conversation follows to `?place=`.

## Consequences

- Copy link builds a sendable link from the record (`placeLink`); the address is never sent.
- Old Places files are set aside whole (no-legacy); there is no migration.
- A reload with an edit in flight may lose that edit.
- Pea works from any MCP client with no window open.
- Model: `ts/tools/kernel-tla/models/PlaceStore.tla`; acts (applied by the host, and by a `?fixture=` window for itself): `ts/packages/agent-contracts/src/place-acts.ts`; window: `ts/apps/web/src/shell/places-navigation.tsx`.
