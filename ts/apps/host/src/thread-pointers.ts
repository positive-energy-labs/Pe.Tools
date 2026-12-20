import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { StateRoot, StateDirectory } from "@pe/host-contracts/storage-types";
import type { Caller } from "@pe/host-contracts/agent";
import { readKvJson, updateKvJson } from "./pe-db-kv.ts";

/*
 * Pointers are transient citations per thread (ADR 0030 rule 10), kept until dismissed.
 * Thread meta stores them and the kernel draws their highlight; there is no journal (ADR 0035 rule 9). A
 * Pointer highlights; it never writes the page's selection, its attention fields or the camera.
 */

type Pointer = z.output<typeof pointerListSchema>[number];

/** The thread's list, newest last. Dismissal removes one entry; nothing expires it. */
interface Pointers {
  threadId: string;
  pointers: readonly Pointer[];
}

/**
 * The pointer surface (ADR 0030 rule 10), injected into the call route. Session
 * is bound by the host once the session roster is available.
 */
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

/** Pea points in its own thread only; a person or a Page names the thread it means. */
export function pointerThread(caller: Caller, named: string | undefined): string {
  if (caller.kind === "pea") return caller.thread;
  if ((caller.kind === "human" || caller.kind === "page") && named) return named;
  throw Error("Pointers belong to a thread: name it, or call from Pea's thread.");
}

const POINTERS_NS = "thread-pointers";
const pointerListSchema = z.array(
  z.object({
    id: z.string(),
    route: z.string(),
    target: z.union([z.string(), z.record(z.string(), z.string())]),
    label: z.string(),
    at: z.string(),
  }),
);

export function openThreadPointers(
  root: StateRoot | StateDirectory,
  knownSession: (id: string) => boolean,
) {
  const current = (threadId: string): Pointers => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    return {
      threadId,
      pointers: readKvJson(root, POINTERS_NS, threadId, pointerListSchema) ?? [],
    };
  };
  const change = (threadId: string, edit: (rows: Pointer[]) => Pointer[]) => {
    if (!knownSession(threadId)) throw Error("Unknown session");
    const pointers =
      updateKvJson(root, POINTERS_NS, threadId, pointerListSchema, (stored) => {
        const prior = stored ?? [];
        const next = edit(prior);
        return next !== prior ? next : stored;
      }) ?? [];
    return { threadId, pointers };
  };
  return {
    read: current,
    // A chat the engine doesn't know yet has no pointers to show.
    snapshot: (threadId: string) =>
      knownSession(threadId) ? current(threadId) : { threadId, pointers: [] },
    point(id: string, input: Omit<Pointer, "id" | "at">) {
      return change(id, (pointers) =>
        pointers.some(
          ({ route, target, label }) =>
            route === input.route &&
            JSON.stringify(target) === JSON.stringify(input.target) &&
            label === input.label,
        )
          ? pointers
          : [...pointers, { ...input, id: randomUUID(), at: new Date().toISOString() }],
      );
    },
    dismiss(id: string, pointerId: string) {
      return change(id, (pointers) =>
        pointers.some((pointer) => pointer.id === pointerId)
          ? pointers.filter((pointer) => pointer.id !== pointerId)
          : pointers,
      );
    },
  };
}
