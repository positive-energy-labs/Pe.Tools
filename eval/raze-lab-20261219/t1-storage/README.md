# Raze lab 2026-12-19, Track 1: storage, identity, ancestry and offline reconciliation

A lab prototype. Nothing here is wired into the product and nothing in the product imports it.

Three competing storage implementations, plus a re-implementation of the shape the product
uses today as the baseline, run the same two-designer week and are held to the same checks and
measurements:

| | What it is | Source |
|---|---|---|
| A | A folder of content-addressed files plus an append-only journal | `src/store-cas.ts` |
| B | One portable SQLite file (WAL while open, single file when closed) | `src/store-sqlite.ts` |
| C | A bare Git repository driven through git plumbing, plus a thin rebuildable index | `src/store-git.ts` |
| D | Baseline, today's shape: SQLite rows for records, a folder of content-addressed files for large payloads | `src/store-sqlite.ts` (`external` flag) |

D is my re-implementation of the Living Project layout (`pe.db` rows plus `blobs/sha256/`), not
the product's code. It exists so the three candidates are compared against the strongest
current shape rather than against each other only.

All four store the same immutable records (`src/model.ts`) under the same acts
(`src/domain.ts`), so every commit, record and object id must come out identical in all four.
The harness asserts that.

## Run it

```bash
node eval/raze-lab-20261219/t1-storage/src/harness.ts --out <output-folder>
```

Needs Node 26 (for built-in `node:sqlite` and TypeScript type stripping), `git`, and for the
ordinary-tools test `jq`, `sqlite3` and `sha256sum`. No install step and no dependencies. Linux
only as written (it uses `SIGKILL`, `bash` and `sync -f`).

Options: `--elements 800` (model size), `--trials 12` (SIGKILL trials per store),
`--only cas,sqlite,git,hybrid`, `--work <scratch-folder>` (default `.artifacts/raze-lab-t1/work`,
deleted at the end).

It writes `benchmarks.json` (every number), `RESULTS.md` (the tables) and `receipts/`
(the full log, the offline why/compare/adopt output per store, and the ordinary-tools
transcripts). Exit code 1 if any check fails, 2 if the run finishes but leaves a store open.

Every store flushes to disk before it acknowledges a write (A: `fsync` per file and directory;
B and D: `synchronous=FULL`; C: `core.fsync=all`). For scale, the harness also prices A with no
flushing and with one filesystem-wide `sync -f` per step; those two rows are labelled as such
and are not the durable configuration.

## What is real and what is not

- Real: disk I/O with fsync, SQLite, git, `SIGKILL` of a writing process, byte scans of share
  files, the Chadds FC-4 extension duct capture and two other real duct fixtures from this repo.
- Shaped like the real thing but generated: geometry. Each element is one `PESG` v1 chunk laid
  out byte for byte as `Pe.Space/GeometryChunkCodec.cs` writes it, but the triangles are
  synthetic. No real captured chunk was available on the Linux host, so the harness runs twice,
  once with fully redundant triangle soup and once with no redundancy, to bracket compression.
- A proxy: the "derivation" classifies the fixture's open end against a rule's auto-join gap.
  It stands in for the real walk only so rule versions have something to disagree about.
- Not covered: Windows and NTFS, cloud-synced folders, concurrent writers on one folder,
  signatures on authorship, anything above about 50 MB per replica.

## Files

| File | Role |
|---|---|
| `src/model.ts` | The record kinds, the one definition of reachability, the `Store` interface |
| `src/domain.ts` | Observe, derive, edit, undo, adopt, why, compare, share, receive |
| `src/payload.ts` | PESG chunks, captures with coverage gaps, the real duct fixtures |
| `src/week.ts` | The week: every requirement as a named check |
| `src/faults.ts` | SIGKILL trials and torn-file cases |
| `src/crash-child.ts`, `src/read-child.ts` | The process that gets killed; the new process that answers a first read |
| `src/store-cas.ts`, `src/store-sqlite.ts`, `src/store-git.ts`, `src/backends.ts` | The stores |
| `src/canon.ts`, `src/tar.ts` | Canonical records and hashing; the share container for A |
| `src/scan.ts` | The leak scanner (raw bytes, every compressed stream, object names) |
| `src/harness.ts` | Runs everything, measures, writes the outputs |
