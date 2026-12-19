/**
 * J5 · Revisit a sync. The host side of the private Revit spool (`<state>/cache/sync-spool`, C#
 * `SyncDigestStore`): every synchronize attempt Revit wrote, imported exactly once into `pe.db`.
 *
 * Per occurrence UUID: verify the digest bytes against Revit's receipt (the bytes' own SHA-256, the
 * decoded document and Source against the occurrence's After basis, the recomputed `ContentId`), put
 * the bytes in the durable `BlobStore` (bytes before references), then ONE authority
 * transaction commits the occurrence row (`kv` `sync_occ`, insert-if-absent) with its document index and
 * a `document-sync` host fact. Only after the commit does the host delete the spool files: it is the
 * only deleter. A crash anywhere re-imports exactly once on the next scan; a missing or unverifiable
 * blob is a dated gap.
 *
 * One spool file never stalls another sync. `validateAndQuarantineSpoolEntry` is the one owner of
 * what a spool entry is. A name is its exact suffix after a whole lowercase UUID stem; any other
 * spool-suffixed name is set aside alone under `rejected/` and never claims the UUID it resembles. An
 * occurrence file of a valid UUID that is not JSON, not an occurrence, misnamed or misdated is set
 * aside together with exactly that UUID's capture and digest (Revit's admission cap counts only
 * top-level files, so nothing is left orphaned there); a malformed capture or unverifiable digest is
 * that sync's failed capture, with no blob. A file that cannot be read at all (an I/O fault, not bad
 * JSON) stays where it is for the next scan, and so does a committed file that cannot be removed.
 *
 * The host never decides that a capture was lost. An occurrence without its capture waits, however
 * long the capture takes: only Revit can tell a slow capture from a dead writer, so a later Revit
 * writes the failed outcome when the occurrence's writer process is provably gone (C#
 * `SyncSpool.SettleAbandoned`). A wall-clock deadline here once recorded slow captures as lost and
 * orphaned the late files.
 */
import { documentBasisSchema } from "@pe/host-contracts/agent";
import { AuthorityDb, BlobStore, Refused, sha256Hex } from "@pe/host-core";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { Clock, type Context, Effect } from "effect";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { contentIdOf, decodeDigest, type ElementVersionDigest } from "./sync-digest.ts";
import {
  docHead,
  gapSchema,
  NS_DOCUMENT,
  NS_RECORD,
  outcomeSchema,
  recordOf,
  refused,
  type SyncOccurrence,
} from "./sync-store.ts";

const { kv, hostFact } = peDbSchema;
/** Occurrence files that never import, kept for the operator below the top level Revit counts. */
const REJECTED_DIR = "rejected";

const spoolOccurrenceSchema = z.strictObject({
  schema: z.literal("pe.sync-occurrence/1"),
  id: z.uuid(),
  // Dates the sync on every Timeline row: an instant the host cannot read is a malformed record.
  at: z.iso.datetime({ offset: true }).refine((at) => Number.isFinite(Date.parse(at))),
  before: documentBasisSchema,
  after: documentBasisSchema,
  status: z.enum(["succeeded", "cancelled", "failed"]),
  synchronizer: z.string().nullable().default(null),
  gaps: z.array(gapSchema),
  /** The Revit process that owes this occurrence its capture (C# `SyncWriter`). */
  writer: z.strictObject({ pid: z.int().positive(), startedAt: z.iso.datetime({ offset: true }) }),
});
const spoolCaptureSchema = z.strictObject({
  schema: z.literal("pe.sync-capture/1"),
  id: z.uuid(),
  outcome: outcomeSchema,
  reason: z.string().nullable().default(null),
  scope: z.string().nullable().default(null),
  contentId: z.string().nullable().default(null),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  sizeBytes: z.int().nonnegative().nullable().default(null),
  rows: z.int().nonnegative().nullable().default(null),
  collectMs: z.int().nonnegative().nullable().default(null),
});
type SpoolCapture = z.output<typeof spoolCaptureSchema>;
type SpoolOccurrence = z.output<typeof spoolOccurrenceSchema>;

/**
 * One spool file, read without ever failing the scan: absent, unreadable (an I/O fault the next scan
 * retries), malformed (bad JSON: permanent) or read. Never conflate the last two kinds of failure.
 */
type SpoolFile<A> =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "read"; readonly value: A };
const readSpoolBytes = (path: string) =>
  Effect.promise(
    (): Promise<SpoolFile<Uint8Array>> =>
      readFile(path).then(
        (b) => ({ kind: "read", value: new Uint8Array(b.buffer, b.byteOffset, b.byteLength) }),
        (e: NodeJS.ErrnoException) =>
          e.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable", reason: String(e) },
      ),
  );
const utf8 = new TextDecoder();
const readSpoolJson = (path: string) =>
  Effect.map(readSpoolBytes(path), (file): SpoolFile<unknown> => {
    if (file.kind !== "read") return file;
    try {
      return { kind: "read", value: JSON.parse(utf8.decode(file.value)) as unknown };
    } catch (error) {
      return { kind: "malformed", reason: String(error) };
    }
  });

interface SpoolFileNote {
  readonly file: string;
  readonly reason: string;
}
export interface ImportReport {
  readonly imported: ReadonlyArray<string>;
  /** Occurrences whose capture has not landed yet, however old; the next scan looks again. */
  readonly waiting: ReadonlyArray<string>;
  /** Never importable: set aside under `rejected/`, each occurrence with its same-ID siblings. */
  readonly rejected: ReadonlyArray<SpoolFileNote>;
  /** Files an I/O fault kept from being read; left in place, and the next scan tries again. */
  readonly unreadable: ReadonlyArray<SpoolFileNote>;
}

/** Test seams: a crash just before the commit or just after it must still import exactly once. */
export interface ImportHooks {
  readonly beforeCommit?: (id: string) => void;
  readonly afterCommit?: (id: string) => void;
}

/** Only these outcomes name retained digest bytes (C# `SyncDigestStore` writes all four fields). */
const RETAINS_DIGEST: ReadonlySet<SpoolCapture["outcome"]> = new Set(["captured", "no-change"]);
const DIGEST_FIELDS = ["sha256", "sizeBytes", "scope", "contentId"] as const;

/**
 * Verify a capture against its bytes and its occurrence. Revit's receipt is a claim: the bytes' own
 * SHA-256, size, decoded document and Source (the occurrence's After basis), scope and `ContentId`
 * must each match it. Every refusal becomes a `failed` capture with its reason: the occurrence is
 * still recorded, and no blob is ever stored under a claim it does not meet.
 */
const verifyCapture = (
  capture: SpoolCapture,
  after: SpoolOccurrence["after"],
  bytes: Uint8Array | undefined,
): { readonly capture: SpoolCapture; readonly bytes: Uint8Array | null } => {
  const failed = (reason: string) => ({
    capture: { ...capture, outcome: "failed" as const, reason, contentId: null },
    bytes: null,
  });
  const named = DIGEST_FIELDS.filter((field) => capture[field] !== null);
  if (!RETAINS_DIGEST.has(capture.outcome))
    return named.length === 0
      ? { capture, bytes: null }
      : failed(`Revit's ${capture.outcome} outcome names digest fields (${named.join(", ")}).`);
  const missing = DIGEST_FIELDS.filter((field) => capture[field] === null);
  if (missing.length > 0)
    return failed(`Revit's ${capture.outcome} outcome is missing ${missing.join(", ")}.`);
  if (!bytes) return failed("The digest bytes are missing from the spool.");
  if (bytes.byteLength !== capture.sizeBytes)
    return failed(
      `The digest is ${bytes.byteLength} bytes; the capture says ${capture.sizeBytes}.`,
    );
  const actual = sha256Hex(bytes);
  if (actual !== capture.sha256)
    return failed(`The digest bytes hash to ${actual}; Revit's capture says ${capture.sha256}.`);
  let digest: ElementVersionDigest;
  try {
    digest = decodeDigest(bytes);
  } catch (error) {
    return failed(`The digest could not be decoded: ${String(error)}`);
  }
  if (digest.documentKey !== after.key)
    return failed(`The digest is of document ${digest.documentKey}; the sync is of ${after.key}.`);
  if (digest.source !== after.source)
    return failed(`The digest names Source ${digest.source}; the sync's is ${after.source}.`);
  if (digest.scope !== capture.scope)
    return failed(`The digest scope ${digest.scope} differs from the capture's ${capture.scope}.`);
  const contentId = contentIdOf(digest);
  if (contentId !== capture.contentId)
    return failed(`The digest content ID ${contentId} differs from Revit's ${capture.contentId}.`);
  return { capture, bytes };
};

/** A spool file's same-ID siblings: Revit writes the occurrence first, then these. */
const SIBLINGS = [".sync.json", ".capture.json", ".digest.json.gz"] as const;
/** C# `Guid.ToString("D")` (`ElementVersionDigestContracts.OccurrenceFile`): lowercase, whole stem. */
const UUID_D = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The occurrence UUID a top-level spool name belongs to: the stem before its exact recognized suffix,
 * and only when that whole stem is a UUID. `undefined` = not a spool file at all (Revit's temporary
 * names, the `rejected/` folder); `null` = a spool suffix on a malformed stem, which owns no siblings.
 */
const spoolIdOf = (name: string): string | null | undefined => {
  const suffix = SIBLINGS.find((s) => name.endsWith(s));
  if (suffix === undefined) return undefined;
  const stem = name.slice(0, -suffix.length);
  return UUID_D.test(stem) ? stem : null;
};
const MALFORMED_NAME =
  "The name is not a sync spool name (<uuid>.sync.json, .capture.json, .digest.json.gz).";

/**
 * Out of the top level, so they no longer count against Revit's `MaxOccurrences` admission: exactly
 * the named files. A move that fails leaves that file in place and says so; the next scan sets it
 * aside again.
 */
const quarantine = (root: string, files: ReadonlyArray<string>, reason: string) =>
  Effect.promise(async (): Promise<SpoolFileNote[]> => {
    await mkdir(join(root, REJECTED_DIR), { recursive: true }).catch(() => undefined);
    const notes = await Promise.all(
      files.map((file) =>
        rename(join(root, file), join(root, REJECTED_DIR, file)).then(
          (): SpoolFileNote => ({ file, reason }),
          (e: NodeJS.ErrnoException): SpoolFileNote | null =>
            e.code === "ENOENT"
              ? null
              : { file, reason: `${reason} It could not be set aside: ${String(e)}` },
        ),
      ),
    );
    return notes.filter((note): note is SpoolFileNote => note !== null);
  });
/** An invalid occurrence file of a well-formed UUID, with exactly that UUID's capture and digest. */
const siblingsOf = (id: string) => SIBLINGS.map((suffix) => `${id}${suffix}`);

/**
 * Remove a committed sync's spool files, the occurrence first (a host killed mid-delete leaves only
 * capture files, swept on the next scan). Each file alone: a fault (a directory squatting on the name,
 * a permission) is that file's note for the next scan, never a recursive delete and never a stop.
 */
const forget = (root: string, id: string) =>
  Effect.promise(async (): Promise<SpoolFileNote[]> => {
    const remove = (file: string) =>
      rm(join(root, file), { force: true }).then(
        (): SpoolFileNote | null => null,
        (e: unknown): SpoolFileNote => ({
          file,
          reason: `Committed, but the file could not be removed; the next scan retries: ${String(e)}`,
        }),
      );
    const first = await remove(`${id}.sync.json`);
    // The occurrence stays: its siblings stay with it, so the next scan sees one committed triple.
    if (first) return [first];
    const rest = await Promise.all([`${id}.capture.json`, `${id}.digest.json.gz`].map(remove));
    return rest.filter((note): note is SpoolFileNote => note !== null);
  });

/** What one occurrence file is, decided before a byte of it is stored. */
type SpoolEntry =
  | { readonly kind: "gone" }
  | { readonly kind: "unreadable"; readonly note: SpoolFileNote }
  | { readonly kind: "rejected"; readonly notes: ReadonlyArray<SpoolFileNote> }
  | { readonly kind: "waiting"; readonly id: string }
  | { readonly kind: "committed"; readonly id: string }
  | {
      readonly kind: "verified";
      readonly occurrence: SpoolOccurrence;
      readonly capture: SpoolCapture;
      readonly bytes: Uint8Array | null;
    };

/**
 * The one decoder of a spool entry. Every malformed shape resolves here and never escapes the scan: a
 * permanent occurrence fault quarantines the occurrence with its siblings; a malformed capture or
 * unverifiable digest becomes the sync's `failed` capture (no bytes); an I/O fault waits in place.
 */
const validateAndQuarantineSpoolEntry = Effect.fn("SyncHandoff.validate")(function* (
  root: string,
  name: string,
  committed: (id: string) => Effect.Effect<boolean, Refused>,
): Effect.fn.Return<SpoolEntry, Refused> {
  const stem = spoolIdOf(name);
  const reject = (reason: string, files = stem ? siblingsOf(stem) : [name]) =>
    Effect.map(quarantine(root, files, reason), (notes) => ({ kind: "rejected" as const, notes }));
  // A malformed name is only itself: it never claims the files of the UUID it resembles.
  if (!stem) return yield* reject(MALFORMED_NAME);
  const file = yield* readSpoolJson(join(root, name));
  if (file.kind === "missing") return { kind: "gone" };
  if (file.kind === "unreadable")
    return { kind: "unreadable", note: { file: name, reason: file.reason } };
  if (file.kind === "malformed")
    return yield* reject(`The occurrence file is not JSON: ${file.reason}`);
  const parsed = spoolOccurrenceSchema.safeParse(file.value);
  if (!parsed.success) return yield* reject(`Not a sync occurrence: ${parsed.error.message}`);
  const occurrence = parsed.data;
  const id = occurrence.id;
  if (id !== stem) return yield* reject(`The file is named ${stem}; the occurrence is ${id}.`);
  // Delivered again after a commit (a host killed before deleting it): only forget it.
  if (yield* committed(id)) return { kind: "committed", id };
  const captureFile = yield* readSpoolJson(join(root, `${id}.capture.json`));
  if (captureFile.kind === "missing") return { kind: "waiting", id };
  if (captureFile.kind === "unreadable")
    return {
      kind: "unreadable",
      note: { file: `${id}.capture.json`, reason: captureFile.reason },
    };
  // Malformed JSON, a wrong shape or another ID: Revit's outcome cannot be known, so it failed.
  const decoded =
    captureFile.kind === "read" ? spoolCaptureSchema.safeParse(captureFile.value) : undefined;
  const capture: SpoolCapture =
    decoded?.success && decoded.data.id === id
      ? decoded.data
      : spoolCaptureSchema.parse({
          schema: "pe.sync-capture/1",
          id,
          outcome: "failed",
          reason: "The capture outcome file is unreadable.",
        });
  const digestFile = RETAINS_DIGEST.has(capture.outcome)
    ? yield* readSpoolBytes(join(root, `${id}.digest.json.gz`))
    : undefined;
  if (digestFile?.kind === "unreadable")
    return {
      kind: "unreadable",
      note: { file: `${id}.digest.json.gz`, reason: digestFile.reason },
    };
  const verified = verifyCapture(
    capture,
    occurrence.after,
    digestFile?.kind === "read" ? digestFile.value : undefined,
  );
  return { kind: "verified", occurrence, ...verified };
});

/**
 * Scan the spool once. Safe to run concurrently with Revit writing (files land by atomic rename) and
 * repeatedly (insert-if-absent); callers serialize their own scans. Each entry is decided alone, so a
 * malformed record never stops the valid sync behind it.
 */
export const importSyncSpool = Effect.fn("SyncHandoff.import")(function* (
  root: string,
  hooks: ImportHooks = {},
): Effect.fn.Return<ImportReport, Refused, AuthorityDb | BlobStore> {
  const authority = yield* AuthorityDb;
  const io = <A>(label: string, f: () => Promise<A>) =>
    Effect.tryPromise({
      try: f,
      catch: (e) => refused("sync.spool", 503, `${label}: ${String(e)}`),
    });
  const names = yield* io("Sync spool could not be listed", () =>
    readdir(root).catch((e: NodeJS.ErrnoException) =>
      e.code === "ENOENT" ? [] : Promise.reject(e),
    ),
  );
  const imported: string[] = [];
  const waiting: string[] = [];
  const rejected: SpoolFileNote[] = [];
  const unreadable: SpoolFileNote[] = [];
  const committed = (id: string) =>
    authority
      .read((db) => recordOf(db, id) !== undefined)
      .pipe(
        Effect.mapError(() => refused("sync.spool", 503, "Sync occurrences could not be read")),
      );
  const forgotten = (id: string) =>
    Effect.map(forget(root, id), (notes) => {
      unreadable.push(...notes);
      return id;
    });
  const occurrenceNames = names.filter((n) => n.endsWith(".sync.json")).sort();
  for (const name of occurrenceNames) {
    const entry = yield* validateAndQuarantineSpoolEntry(root, name, committed);
    if (entry.kind === "gone") continue;
    if (entry.kind === "unreadable") unreadable.push(entry.note);
    else if (entry.kind === "rejected") rejected.push(...entry.notes);
    else if (entry.kind === "waiting") waiting.push(entry.id);
    else if (entry.kind === "committed") imported.push(yield* forgotten(entry.id));
    else imported.push(yield* commitOccurrence(entry, hooks).pipe(Effect.flatMap(forgotten)));
  }
  // Capture files whose occurrence file is gone. Revit writes the occurrence first and only the host
  // removes it, so one that is absent now (looked up again: it may have landed after the listing) was
  // committed (forgotten here) or set aside (its late siblings join it under `rejected/`). A capture
  // name with a malformed stem belongs to no occurrence and is set aside alone.
  const occurrences = new Set(occurrenceNames);
  const captures = names.filter((n) => !n.endsWith(".sync.json") && spoolIdOf(n) !== undefined);
  const misnamed = captures.filter((n) => spoolIdOf(n) === null).sort();
  if (misnamed.length > 0) rejected.push(...(yield* quarantine(root, misnamed, MALFORMED_NAME)));
  const orphans = new Set(
    captures
      .map(spoolIdOf)
      .filter((id): id is string => typeof id === "string")
      .filter((id) => !occurrences.has(`${id}.sync.json`)),
  );
  for (const id of [...orphans].sort()) {
    if (yield* committed(id)) yield* forgotten(id);
    else if (
      !(yield* readSpoolBytes(join(root, `${id}.sync.json`)).pipe(
        Effect.map((f) => f.kind !== "missing"),
      ))
    )
      rejected.push(
        ...(yield* quarantine(root, siblingsOf(id), "no occurrence file and no committed sync")),
      );
  }
  return { imported, waiting, rejected, unreadable };
});

/**
 * Commit one verified occurrence: bytes before references, then ONE authority transaction (record,
 * document index, host fact). Insert-if-absent, so a crash anywhere re-imports exactly once.
 */
const commitOccurrence = Effect.fn("SyncHandoff.commit")(function* (
  entry: Extract<SpoolEntry, { kind: "verified" }>,
  hooks: ImportHooks,
): Effect.fn.Return<string, Refused, AuthorityDb | BlobStore> {
  const authority = yield* AuthorityDb;
  const { occurrence, capture } = entry;
  const id = occurrence.id;
  const now = yield* Clock.currentTimeMillis;
  // Bytes before references: a crash after this put leaves an unreferenced byte, never a dangling row.
  const blob = entry.bytes
    ? yield* (yield* BlobStore)
        .put(entry.bytes, true)
        .pipe(Effect.mapError(() => refused("sync.spool", 503, "Sync digest could not be stored")))
    : null;
  // Verified above; a store that keyed the bytes otherwise must never be referenced.
  if (blob && blob.sha256 !== capture.sha256)
    return yield* refused("sync.spool", 503, `Sync digest ${id} was stored under ${blob.sha256}`);
  const record: SyncOccurrence = {
    id,
    document: occurrence.after.key,
    at: new Date(Date.parse(occurrence.at)).toISOString(),
    before: occurrence.before,
    after: occurrence.after,
    status: occurrence.status,
    synchronizer: occurrence.synchronizer,
    gaps: occurrence.gaps,
    capture: {
      outcome: capture.outcome,
      reason: capture.reason,
      scope: capture.scope,
      contentId: capture.contentId,
      blob: blob ? { sha256: blob.sha256, sizeBytes: blob.sizeBytes } : null,
      rows: capture.rows,
      collectMs: capture.collectMs,
    },
    importedMs: now,
  };
  hooks.beforeCommit?.(id);
  yield* authority
    .tx("sync.occurrence.import", (tx) => {
      const landed = tx
        .insert(kv)
        .values({ ns: NS_RECORD, key: id, value: JSON.stringify(record) })
        .onConflictDoNothing()
        .returning({ key: kv.key })
        .all();
      if (landed.length === 0) return false;
      tx.insert(kv)
        .values({
          ns: NS_DOCUMENT,
          key: `${docHead(record.document)}|${record.at}|${id}`,
          value: id,
        })
        .returning({ key: kv.key })
        .all();
      tx.insert(hostFact)
        .values({
          kind: "document-sync",
          payloadJson: JSON.stringify({ kind: "document-sync", id, document: record.document }),
          createdMs: Date.parse(record.at),
        })
        .returning({ seq: hostFact.seq })
        .all();
      return true;
    })
    .pipe(
      Effect.mapError(() => refused("sync.spool", 503, "Sync occurrence could not be committed")),
    );
  hooks.afterCommit?.(id);
  // Committed (now or by an earlier scan): only now may the spool forget it.
  return id;
});

/**
 * One scan at a time over `root`, started now and again on each call; a call during a scan runs
 * exactly one more scan after it. Rejected files are logged and left for the operator.
 */
export function syncImporter(
  root: string,
  run: <A, E>(work: Effect.Effect<A, E>) => Promise<A>,
  services: Context.Context<AuthorityDb | BlobStore>,
) {
  let scan: Promise<void> | null = null;
  let again = false;
  const trigger = () => {
    if (scan) {
      again = true;
      return;
    }
    scan = run(importSyncSpool(root).pipe(Effect.provide(services)))
      .then(({ rejected, unreadable }) => {
        for (const { file, reason } of rejected)
          console.warn(`Sync spool file ${file} was not imported: ${reason}`);
        for (const { file, reason } of unreadable)
          console.warn(
            `Sync spool file ${file} could not be read; the next scan retries: ${reason}`,
          );
      })
      .catch((error) => console.warn("Sync spool import failed", error))
      .finally(() => {
        scan = null;
        if (again) {
          again = false;
          trigger();
        }
      });
  };
  trigger();
  return trigger;
}
