# 0063: The pointer alone binds a project home

Date: 2026-11-30. Status: accepted. Source: kaitpw's ruling in the toolbar crusade, "id say go ahead and delete the marker". Supersedes the project marker of [ADR 0037](0037-three-content-homes-one-write-door.md) rule 1 (its 2026-11-17 amendment had already removed the firm marker). See the [homes ledger](../features/homes/LEDGER.md).

## Context

A project home needed two facts to agree: the model's `_PE_ProjectHome` pointer (Project Information) and a `pe-home.json` file reading `{"tier":"project"}` inside `<shared drive root>\<pointer>\Pe.Tools`. The toolbar's set-project-home act therefore wrote the pointer under the document fence and then created the marker on the shared drive. That second write needed its own conflict checks, a partial-success state when the pointer landed but the marker did not, and a race between two people binding the same folder. The marker also let a caller with a file and no document walk up the folder tree to find a project (`projectHomeAbove`), which only Pea's `read_document` did. The owner wants the model's project information to be the only source of truth.

## Decision

1. **The document's pointer is the only source of truth, judged by one rule.** The project home is `<shared drive root>\<pointer>\Pe.Tools`. One function decides it, `acceptProjectHome` in `ts/packages/host-contracts/src/product-paths.ts`, mirrored by `ProductPathing.AcceptProjectHome` in C# and asserted by both from `runtime-ownership.fixture.json`. It binds when:
   - the pointer is a relative path of stable segments, by one strict syntax that the C# model blob (`ProjectHomePointer.Create`) also uses (`ProductPathing.IsProjectPointer`, TS `stableProjectSegment`): no control, format (such as a byte order mark or a zero-width space), surrogate, line or paragraph separator character; none of `\ / : * ? " < > |`; no space separator at either end; no trailing dot; and no trimming;
   - every folder from the shared drive root down to the project folder exists and is a directory, not a junction or symlink;
   - `Pe.Tools` is absent (the first write into the home creates it) or a directory, never a file, a link (dangling or not) or an unreadable entry;
   - and `Pe.Tools` is not the firm home, compared by resolved directory identity (TS native real path; C# the final path of an open directory handle, `FinalPaths`), so a firm path that is a junction to the project's `Pe.Tools`, or a short (8.3) spelling of it, is refused too.

   Otherwise it returns a named refusal (`no-pointer`, `no-firm-home`, `invalid-pointer`, `project-missing`, `outside-shared-root`, `child-file`, `child-link`, `child-unreadable`, `firm-alias`), and `projectHomeRefusalText` gives its words. The picker runs it before the native pointer write, so a selection the readers would refuse is never written. Every read resolver, the settings write door and the project settings identity use it too. No file in the folder is read to decide.
2. **No home has a marker.** `homeMarkerFileName`, `markerTier` and `HomeFacts.marker` are deleted in TS, and `HomeMarkerFileName` and `MarkerTier` in C#. The shared fixture (`runtime-ownership.fixture.json`) loses its `markers` table.
3. **Setting the project home writes only the pointer.** `project.home.set` is a native write under the exact document fence. It takes the same process-incarnation check as other native operations, and its target must be exactly one held opening of a project document, which is stricter than the generic document target. It writes nothing into the project folder.
4. **No caller finds a project from a file's location.** `projectHomeAbove` is deleted. A caller names its target: `read_document` takes an optional `documentKey`, and its parse is kept in that document's project home when the file's real path is inside that project folder, else in this machine's state. A parse never crosses into another project's home.
5. **No migration.** A `pe-home.json` left in an existing folder is harmless and never read.

## Consequences

- A project folder that is moved or renamed leaves the model unbound until someone sets the pointer again; nothing writes into a folder that is gone.
- Any existing project folder that a model names is a project home, whether or not Pe ever wrote there. The pointer is still untrusted model data, so it cannot name a project folder or `Pe.Tools` home folder outside the shared drive root, including through a link. A link further down, inside `Pe.Tools` (`Settings`, `Derived`, `Pods`), is not checked by the resolvers; the write door owes that check (homes ledger, Owed).
- The partial-success state and the race between two binders are gone with the marker write.
- Not closed: a folder swapped for a link between the resolve and a later write. The parent had the same window; the full fix is a real-path check inside the write door (homes ledger, Owed).
- `read_document` without a `documentKey` never shares its parse with the project, even for a file inside a project folder.
- The project settings identity (`projectSettingsHomeId`) is the hash of the accepted project folder's real path plus `Pe.Tools`. It exists before `Pe.Tools` does, so a fresh project is ready for its first toolbar choice, and it is unchanged once that write creates the folder.
- The rule reads the disk synchronously in the sync resolvers (`lstat` per segment, `realpath` once), so a hung project drive blocks a request the same way a hung firm drive does (pods ledger, O-HOMES).
