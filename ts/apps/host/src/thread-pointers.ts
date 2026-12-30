import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { StateRoot, StateDirectory } from "@pe/host-contracts/storage-types";
import type { Caller } from "@pe/host-contracts/agent";
import type { CoreDb } from "@pe/host-core/ports";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { decodeJson, readPeDb, writePeDb } from "./pe-db-kv.ts";

const { pointer } = peDbSchema;
const pointerSchema = z.object({
  id: z.string(),
  route: z.string(),
  target: z.union([z.string(), z.record(z.string(), z.string())]),
  label: z.string(),
  at: z.string(),
});
type Pointer = z.output<typeof pointerSchema>;
interface Pointers {
  threadId: string;
  pointers: readonly Pointer[];
}
export interface ThreadPointers {
  read(threadId: string): Pointers;
  point(threadId: string, input: Omit<Pointer, "id" | "at">): Pointers;
  dismiss(threadId: string, id: string): Pointers;
}
export type ThreadPointerPort = ReturnType<typeof threadPointerPort>;

export function threadPointerPort() {
  let bound: ThreadPointers | null = null;
  const owner = () => {
    if (!bound) throw Error("Thread pointers are unavailable until the session roster has loaded.");
    return bound;
  };
  return {
    bind: (threads: ThreadPointers) => void (bound = threads),
    read: (threadId: string) => owner().read(threadId),
    point: (threadId: string, input: Omit<Pointer, "id" | "at">) => owner().point(threadId, input),
    dismiss: (threadId: string, id: string) => owner().dismiss(threadId, id),
  } satisfies ThreadPointers & { bind(threads: ThreadPointers): void };
}

export function pointerThread(caller: Caller, named: string | undefined): string {
  if (named !== undefined) return named;
  if (caller.kind === "pea") return caller.thread;
  throw Error("Pointers belong to a thread: name it, or call from Pea's thread.");
}

const readRows = (db: CoreDb, threadId: string): Pointer[] =>
  db
    .select()
    .from(pointer)
    .where(eq(pointer.threadId, threadId))
    .orderBy(asc(pointer.ord))
    .all()
    .flatMap((r) => {
      const p = decodeJson("pointer", r.id, r.payloadJson, pointerSchema);
      return p ? [p] : [];
    });

export function openThreadPointers(
  root: StateRoot | StateDirectory,
  knownSession: (id: string) => boolean,
) {
  const change = (threadId: string, label: string, fn: (tx: CoreDb) => Pointer[]): Pointers => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    return { threadId, pointers: writePeDb(root, label, fn) };
  };
  const current = (threadId: string): Pointers => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    return { threadId, pointers: readPeDb(root, [], (db) => readRows(db, threadId)) };
  };
  return {
    read: current,
    snapshot: (threadId: string) =>
      knownSession(threadId) ? current(threadId) : { threadId, pointers: [] },
    point: (threadId: string, input: Omit<Pointer, "id" | "at">) =>
      change(threadId, "pointer.point", (tx) => {
        const rows = readRows(tx, threadId);
        const dup = rows.some(
          (r) =>
            r.route === input.route &&
            JSON.stringify(r.target) === JSON.stringify(input.target) &&
            r.label === input.label,
        );
        if (dup) return rows;
        const added: Pointer = { ...input, id: randomUUID(), at: new Date().toISOString() };
        const row = {
          id: added.id,
          threadId,
          ord: rows.length,
          payloadJson: JSON.stringify(added),
        };
        tx.insert(pointer).values(row).run();
        return [...rows, added];
      }),
    dismiss: (threadId: string, id: string) =>
      change(threadId, "pointer.dismiss", (tx) => {
        tx.delete(pointer)
          .where(and(eq(pointer.threadId, threadId), eq(pointer.id, id)))
          .run();
        return readRows(tx, threadId);
      }),
  };
}
