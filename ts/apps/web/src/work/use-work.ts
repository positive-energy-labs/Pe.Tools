import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  WORK_TIMELINE_READ,
  bindFile,
  bindWork,
  workQuery,
  type FileAddress,
  refusalText,
  workKey,
  workTimelineSchema,
  type DocumentKey,
  type JsonValue,
  type RouteStatePatch,
  type RouteStateWriteResult,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { feed, type FeedClient } from "./feed-client";
import { feedSnapshot } from "./feed-snapshot";

/** Where a tool's Work lives: an open document, or one home file. Null opens no Work. */
export type WorkBinding = { readonly target: DocumentKey } | { readonly file: FileAddress } | null;
/** The part of a tool this hook reads: the route that owns the Work and the schema of its document. */
export interface WorkTool<TSchema extends z.ZodType = z.ZodType> {
  readonly route: string;
  readonly schema: TSchema;
}
type WorkOutcome =
  | { readonly ok: true; readonly revision: number }
  /** `stale`: the Work moved past the revision this edit was made on; the snapshot is read again. */
  | { readonly ok: false; readonly stale: boolean; readonly error: string };
export interface WorkEdit {
  /** What History calls this edit. */
  readonly label?: string;
  /** Route presentation kept beside the edit in History. */
  readonly meta?: JsonValue;
  /** Explicit raw restore (`work.apply` `kind: "restore"`). Default: `"apply"`. */
  readonly kind?: "apply" | "restore";
}
interface Held<T> {
  readonly doc: T;
  readonly revision: number;
  /** The feed position this document was read at. */
  readonly seq: number;
}
interface WorkPorts {
  readonly feed: FeedClient;
  readonly client: Pick<typeof peClient, "response">;
}

const viewSchema = z.object({ doc: z.unknown(), revision: z.number(), seq: z.number() });
const timelineSchema = z.object({ value: z.object({ data: workTimelineSchema }) });

/** A write door answers its result; on a non-OK status the result rides in `error.details`. */
async function writeResult(response: Response): Promise<RouteStateWriteResult> {
  const wire = await response.json().catch(() => null);
  const result = response.ok ? wire : wire?.error?.details;
  if (typeof result?.ok === "boolean") return result;
  const error = wire?.error?.message ?? `Work write failed (${response.status})`;
  return { ok: false, kind: "error", error, hint: "Read the Work again before retrying" };
}

/** One Work, held current by the feed, with the host's write and step doors. No React. */
function openWork<TSchema extends z.ZodType>(
  key: WorkKey,
  schema: TSchema,
  { feed, client }: WorkPorts,
) {
  type Doc = z.infer<TSchema>;
  const address = workKey(key);
  const input = {
    params: { route: key.route },
    query: workQuery(key),
  };
  const snapshot = feedSnapshot<Held<Doc>>({
    feed,
    async load(signal) {
      const response = await client.response("work.get", input, { signal });
      if (!response.ok) throw Error(`Work read refused (${response.status})`);
      const view = viewSchema.parse(await response.json());
      return { doc: schema.parse(view.doc), revision: view.revision, seq: view.seq };
    },
    stale: (fact, held) =>
      fact.event.kind === "work" &&
      fact.event.key === address &&
      fact.event.revision !== held?.revision &&
      fact.seq > (held?.seq ?? -1),
  });
  /** Adopt the document a write answered; a refusal or an unreadable answer reads the Work again. */
  const adopt = (held: Held<Doc>, written: RouteStateWriteResult) => {
    if (!written.ok) {
      const stale = "code" in written && written.code === "stale_revision";
      if (stale) snapshot.reload();
      return { result: { ok: false, stale, error: refusalText(written) } as const };
    }
    const doc = schema.safeParse(written.doc);
    if (!doc.success) snapshot.reload();
    return {
      result: { ok: true, revision: written.revision } as const,
      ...(doc.success && { value: { ...held, doc: doc.data, revision: written.revision } }),
    };
  };
  const unloaded = { result: { ok: false, stale: false, error: "Work is not loaded" } } as const;
  /** The host names the step it would take (`work.timeline`); it is sent back as the step's fence. */
  const step = (direction: "undo" | "redo") =>
    snapshot.write<WorkOutcome>(async (held) => {
      if (!held) return unloaded;
      const body = {
        subscription: crypto.randomUUID(),
        generation: 0,
        read: WORK_TIMELINE_READ,
        args: { works: [key] },
      };
      const read = await client.response("reads.value", { body });
      await client.response("reads.value", { body: { ...body, release: true } });
      if (!read.ok) throw Error(`Timeline read refused (${read.status})`);
      const timeline = timelineSchema.parse(await read.json()).value.data;
      const expected = timeline[direction];
      if (!expected) {
        const error = timeline.refusal[direction] ?? `Nothing to ${direction}`;
        return { result: { ok: false, stale: false, error } };
      }
      const response = await client.response("work.history", {
        ...input,
        body: { direction, works: [key], expected },
      });
      return adopt(held, await writeResult(response));
    });
  return {
    key,
    get: snapshot.get,
    subscribe: snapshot.subscribe,
    start: snapshot.start,
    /** Patch the Work on the revision held. Edits are sent in order, each on the one before it. */
    apply: (patches: readonly RouteStatePatch[], edit: WorkEdit = {}) =>
      snapshot.write<WorkOutcome>(async (held) => {
        if (!held) return unloaded;
        const response = await client.response("work.apply", {
          ...input,
          body: {
            ...edit,
            patches: [...patches],
            expectedRevision: held.revision,
            press: crypto.randomUUID(),
          },
        });
        return adopt(held, await writeResult(response));
      }),
    /** Raw restore over `work.apply` with `kind: "restore"`. */
    restore: (patches: readonly RouteStatePatch[], edit: Omit<WorkEdit, "kind"> = {}) =>
      snapshot.write<WorkOutcome>(async (held) => {
        if (!held) return unloaded;
        const response = await client.response("work.apply", {
          ...input,
          body: {
            ...edit,
            kind: "restore",
            patches: [...patches],
            expectedRevision: held.revision,
            press: crypto.randomUUID(),
          },
        });
        return adopt(held, await writeResult(response));
      }),
    undo: () => step("undo"),
    redo: () => step("redo"),
  };
}

const closedOutcome = async () =>
  ({ ok: false, stale: false, error: "No Work is open: pick a document or a file" }) as const;
/** No binding opens no Work: nothing loads, and every write refuses. */
const closedSnapshot = { value: undefined, error: null, loading: false } as const;
const closedWork = {
  key: null,
  get: () => closedSnapshot,
  subscribe: () => () => {},
  start: () => {},
  apply: closedOutcome,
  restore: closedOutcome,
  undo: closedOutcome,
  redo: closedOutcome,
} as const;

/**
 * A tool's Work at a binding (ADR 0067, Contract 3): the host's snapshot `{ doc, revision, seq }`,
 * kept current by the tab's feed and read again after a gap. `apply` sends `expectedRevision`, and
 * `undo` / `redo` take the host Timeline's next step.
 */
export function useWork<TSchema extends z.ZodType>(
  binding: WorkBinding,
  tool: WorkTool<TSchema>,
  ports: WorkPorts = { feed, client: peClient },
) {
  const key =
    binding === null
      ? null
      : "target" in binding
        ? bindWork(tool.route, binding.target)
        : bindFile(binding.file);
  const address = key && workKey(key);
  const work = useMemo(
    () => (key ? openWork(key, tool.schema, ports) : closedWork),
    // `address` is the key's identity; `key` itself is rebuilt each render.
    [address, tool.schema, ports.feed, ports.client],
  );
  useEffect(() => work.start(), [work]);
  const { value, error, loading } = useSyncExternalStore(work.subscribe, work.get);
  return {
    key: work.key,
    doc: value?.doc,
    revision: value?.revision,
    seq: value?.seq,
    loading,
    error,
    apply: work.apply,
    restore: work.restore,
    undo: work.undo,
    redo: work.redo,
  };
}

export type { WorkOutcome };
