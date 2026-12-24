# 0079. Recorded decisions are write-once files in the project home

Accepted by the owner on 2026-12-24, after a map signed by six threads and two outside designs that reached the same shape independently. Amends [0037](0037-three-content-homes-one-write-door.md) rule 6. Builds on [0035](0035-route-slots-subjectref-one-notice-feed.md) (`SubjectRef`), [0058](0058-the-home-ladder.md) (the Project Information record), [0077](0077-shared-capabilities-after-admission.md) and [0078](0078-a-pod-and-a-built-in-are-one-product-record.md). The plan that builds it is the [foundations map](../features/host/MAP.md).

## Context

An engineer's judgment (ignore this join, this room gets 420 CFM, this schedule is exempt from the standard) lives today either in one machine's Work or in the model, keyed on a numeric element id. A coworker never sees the first. The second breaks: in Revit 2026 a synchronize renumbered `ElementId`s while `UniqueId`s held, and two people cannot both write the single Project Information record.

The owner wants coworkers to share these judgments and will not operate a service: "cloud feels like the only one thatll work", then, of a peer mesh, "that sounds extraordinarily overbuilt". The firm already shares one Google Drive folder per project. Measured on that Drive between a Windows PC and a Mac, 953 of 953 files arrived whole, in seconds to minutes, but Drive gives no signal that separates "nothing new" from "not syncing", uploads a killed writer's half file under its final name, and silently replaces a file rewritten under the same name.

## Decision

1. **A recorded decision is one file in the project home, written once and named by the SHA-256 of its bytes.** A declared fact that has no parameter to live in, such as a U-value for a window in a linked model or which report room a room matches, is recorded the same way. The files are the only stored truth. Each machine folds them into its local database, which is derived and can be rebuilt.
2. **A reader accepts a file only when its bytes match its name.** Half files, temporary names and rewrites are therefore ignored without any locking.
3. **A decision names** its subject (a `SubjectRef` on `UniqueId`; never a numeric id or a position), its cell, the value with its label and unit, who recorded it, why, and the file it replaces if any. An element in a linked model is named by the link instance's `UniqueId` and the element's `UniqueId`, never by a document path. The decision set comes from the folder the file sits in, so a copy can start from its source's files unchanged.
4. **It stores what it was made against:** the input values with units, the elements it covers and the calculation version. Needs-review is computed by comparing those to the current readings and is never stored. When a reading is unavailable the answer is "can't check", not "fine".
5. **Changing or withdrawing a decision writes a new file that names the old one.** If two unreplaced files give one subject and cell different values, both are shown and the later is used, ties broken by hash, until a file naming both closes it.
6. **A staged value is never a file.** Pea stages by default and records or applies when told or permitted. That permission is an ordinary per-user, per-product setting; nothing guards who sets it (0077).
7. **The person is the Autodesk sign-in.** With Revit closed, it is the last sign-in this machine saw; a machine that has never seen one cannot record.
8. **A model belongs to a decision set through a minted id stamped once on Project Information.** Revit cannot tell a moved central from a copy (a copy shares every element `UniqueId`), so Pe asks once. A copy starts from its source's decisions and then diverges.
9. **A source document a decision cites is stored beside it under its hash,** so a coworker can open the citation.
10. **A receipt of what was written to Revit stays on the machine that wrote it.**

## Consequences

- Rule 6 of 0037 already allowed authored files and write-once files named by hash. This says a recorded decision and its source document are such files. Work, journals, SQLite, run output and receipts still never enter a shared home.
- Stored Ducts rulings keyed on numeric ids are dropped, not migrated.
- Because Drive cannot say whether it is syncing, the product shows when each teammate was last heard from and never claims to be up to date.
- Two computers that create the folder at once leave Drive holding two of them, renamed differently on each (`Pe (1).Tools`, `Pe 2.Tools`), and Drive never merges them. So a read takes as one store every folder whose name is the original plus only the ` (N)` or ` N` a sync client adds, with one or two digits, and writes nothing; a folder someone renamed, such as `Pe.Tools - old` or `Pe.Tools 2025`, is an archive and is never used; a write goes to the exact name, else the first match by name, and creates a folder only when neither exists.
- A first read costs about a second a file. A bundle that lets a new machine catch up in one read is owed before any project nears a few hundred decisions, and is not built.
- UNPROVEN[not run]: a machine offline for an hour then catching up; two Google accounts; a second real Autodesk user; cloud models; whether a linked element's `UniqueId` survives a re-issued link.
- Owner, on admitting more than decisions and their sources to the shared folder: "I just dont want to grow a bunch of new SoT. I'd rather keep it simple and compromise." Publishing receipts and snapshots was cut for that reason.

## Considered options

- **A hash of the inputs instead of their values.** Smaller, but needs-review could say only that something changed, not what.
- **A hosted backend.** Rejected in the homes ledger on 2026-11-11: it makes a solo developer the operator of a service. [0072](0072-portable-effect-host-core.md) keeps that door open for later.
- **A peer mesh between hosts.** The owner's word was overbuilt, and it fails whenever the other machine is off.
- **The Revit model.** One writer at a time, and nothing can be edited with Revit closed.
