import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  WORK_TIMELINE_READ,
  bindFile,
  bindWork,
  feedDep,
  refusalText,
  staleUnder,
  statelessReadResponse,
  workKey,
  workQuery,
  workTimelineSchema,
  type DocumentKey,
  type FeedFact,
  type FileAddress,
  type JsonValue,
  type RouteStatePatch,
  type RouteStateWriteResult,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { feed, type FeedClient } from "./feed";

/** Where a tool's Work lives: an open document, or one home file. Null opens no Work. */
export type WorkBinding = { readonly target: DocumentKey } | { readonly file: FileAddress } | null;

/** The part of a tool this hook reads: the route that owns the Work and the schema of its document. */
export interface WorkTool<TSchema extends z.ZodType = z.ZodType> {
  readonly route: string;
  readonly schema: TSchema;
}

export type WorkOutcome =
  | { readonly ok: true; readonly revision: number }
  /** `stale`: the Work moved past the revision this edit was made on; the snapshot is read again. */
  | { readonly ok: false; readonly stale: boolean; readonly error: string };

interface WorkEdit {
  /** What History calls this edit. */
  readonly label?: string;
  /** Route presentation kept beside the edit in History. */
  readonly meta?: JsonValue;
  /** Explicit raw restore (`work.apply` `kind: "restore"`). Default: `"apply"`. */
  readonly kind?: "apply" | "restore";
}

/** Minimal Work surface needed by Work cells and plain route editors. */
export interface WorkDoor {
  /** Null when no document or file is bound: nothing loads and every write refuses. */
  readonly key: WorkKey | null;
  readonly doc: unknown;
  readonly revision: number | undefined;
  readonly loading: boolean;
  readonly error: string | null;
  readonly apply: (patches: readonly RouteStatePatch[], edit?: WorkEdit) => Promise<WorkOutcome>;
  readonly restore: (
    patches: readonly RouteStatePatch[],
    edit: Omit<WorkEdit, "kind"> & { readonly pointId: string },
  ) => Promise<WorkOutcome>;
  readonly undo: () => Promise<WorkOutcome>;
  readonly redo: () => Promise<WorkOutcome>;
}

interface Held<T> {
  readonly doc: T;
  readonly revision: number;
  readonly seq: number;
}

interface WorkState<T> {
  readonly value: Held<T> | undefined;
  readonly error: string | null;
  readonly loading: boolean;
}

interface WorkPorts {
  readonly feed: FeedClient;
  readonly client: Pick<typeof peClient, "response">;
}

const viewSchema = z.object({ doc: z.unknown(), revision: z.number(), seq: z.number() });
const timelineSchema = statelessReadResponse(workTimelineSchema);

async function writeResult(response: Response): Promise<RouteStateWriteResult> {
  const wire = await response.json().catch(() => null);
  const result = response.ok ? wire : wire?.error?.details;
  if (typeof result?.ok === "boolean") return result;
  const error = wire?.error?.message ?? `Work write failed (${response.status})`;
  return { ok: false, kind: "error", error, hint: "Read the Work again before retrying" };
}

/** One Work, held current by the feed over canonical `feedDep.work`, with serialized write doors. */
function openWork<TSchema extends z.ZodType>(
  key: WorkKey,
  schema: TSchema,
  { feed: source, client }: WorkPorts,
) {
  type Doc = z.infer<TSchema>;
  const dep = feedDep.work(workKey(key));
  const deps: readonly string[] = [dep];
  const input = { params: { route: key.route }, query: workQuery(key) };

  let state: WorkState<Doc> = { value: undefined, error: null, loading: true };
  const listeners = new Set<() => void>();
  let inflight: AbortController | null = null;
  let writes = 0;
  let written: Promise<unknown> = Promise.resolve();
  let arrived: FeedFact[] = [];
  let missed = false;

  const publish = (next: WorkState<Doc>) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const isStale = (fact: FeedFact, held: Held<Doc> | undefined): boolean =>
    staleUnder({ seq: held?.seq ?? -1, deps }, fact) &&
    (fact.event.kind !== "work" || fact.event.revision !== held?.revision);

  const settle = (next: Pick<WorkState<Doc>, "value" | "error">) => {
    inflight = null;
    const again = missed || arrived.some((fact) => isStale(fact, next.value));
    arrived = [];
    missed = false;
    publish({ ...next, loading: again });
    if (again) reload();
  };

  const reload = () => {
    inflight?.abort();
    const controller = (inflight = new AbortController());
    if (!state.loading) publish({ ...state, loading: true });
    void source
      .ready()
      .then(async () => {
        const response = await client.response("work.get", input, { signal: controller.signal });
        if (!response.ok) throw Error(`Work read refused (${response.status})`);
        const view = viewSchema.parse(await response.json());
        return { doc: schema.parse(view.doc), revision: view.revision, seq: view.seq };
      })
      .then(
        (value) => controller.signal.aborted || settle({ value, error: null }),
        (error: unknown) =>
          controller.signal.aborted ||
          settle({
            value: state.value,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
  };

  const write = <R>(
    send: (
      held: Held<Doc> | undefined,
    ) => Promise<{ readonly result: R; readonly value?: Held<Doc> }>,
  ): Promise<R> => {
    writes += 1;
    const sent = written.then(() => send(state.value));
    written = sent
      .then(
        (answer) => answer.value,
        () => undefined,
      )
      .then((value) => {
        writes -= 1;
        if (value !== undefined) {
          inflight?.abort();
          settle({ value, error: null });
        } else if (!inflight) {
          settle(state);
        }
      });
    return written.then(() => sent).then((answer) => answer.result);
  };

  const adopt = (
    held: Held<Doc>,
    result: RouteStateWriteResult,
  ): { readonly result: WorkOutcome; readonly value?: Held<Doc> } => {
    if (!result.ok) {
      const stale = "code" in result && result.code === "stale_revision";
      if (stale) reload();
      return { result: { ok: false, stale, error: refusalText(result) } };
    }
    const doc = schema.safeParse(result.doc);
    if (!doc.success) reload();
    return {
      result: { ok: true, revision: result.revision },
      ...(doc.success && { value: { ...held, doc: doc.data, revision: result.revision } }),
    };
  };

  const unloaded: { readonly result: WorkOutcome } = {
    result: { ok: false, stale: false, error: "Work is not loaded" },
  };

  const step = (direction: "undo" | "redo") =>
    write<WorkOutcome>(async (held) => {
      if (!held) return unloaded;
      const body = { read: WORK_TIMELINE_READ, args: { works: [key] } };
      const read = await client.response("reads.value", { body });
      if (!read.ok) throw Error(`Timeline read refused (${read.status})`);
      const timeline = timelineSchema.parse(await read.json()).value;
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
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start: () => {
      const release = source.subscribe({
        fact(fact) {
          if (inflight || writes) arrived.push(fact);
          else if (isStale(fact, state.value)) reload();
        },
        gap() {
          if (inflight || writes) missed = true;
          else reload();
        },
      });
      reload();
      return () => {
        release();
        inflight?.abort();
        inflight = null;
      };
    },
    apply: (patches: readonly RouteStatePatch[], edit: WorkEdit = {}) =>
      write<WorkOutcome>(async (held) => {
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
    restore: (
      patches: readonly RouteStatePatch[],
      { pointId, ...edit }: Omit<WorkEdit, "kind"> & { readonly pointId: string },
    ) =>
      write<WorkOutcome>(async (held) => {
        if (!held) return unloaded;
        // History checkpoint Restore writes recorded Work back onto live Work as a forward
        // `"apply"` edit (undoable on the live Timeline, unlike `kind: "restore"` inverse replay).
        // While viewing `?at=`, `held` contains the checkpoint's recorded Work/revision, never live
        // Work. `hostFetch` always keeps `x-pe-history-point` intact; `x-pe-history-restore` proves
        // Restore intent so the host verifies document+route match before exposing live revision
        // on `work.get` and admitting `work.apply`.
        const restoreHeaders = { headers: { "x-pe-history-restore": pointId } };
        const liveRes = await client.response("work.get", input, restoreHeaders);
        if (!liveRes.ok) {
          const refused = await writeResult(liveRes);
          return {
            result: {
              ok: false,
              stale: false,
              error: refused.ok ? `Work read refused (${liveRes.status})` : refusalText(refused),
            },
          };
        }
        const live = viewSchema.parse(await liveRes.json());
        const response = await client.response(
          "work.apply",
          {
            ...input,
            body: {
              ...edit,
              kind: "apply",
              patches: [...patches],
              expectedRevision: live.revision,
              press: crypto.randomUUID(),
            },
          },
          restoreHeaders,
        );
        const result = await writeResult(response);
        if (!result.ok) {
          const stale = "code" in result && result.code === "stale_revision";
          return { result: { ok: false, stale, error: refusalText(result) } };
        }
        // Keep `held` showing the checkpoint snapshot while still viewing `?at=`.
        return { result: { ok: true, revision: result.revision } };
      }),
    undo: () => step("undo"),
    redo: () => step("redo"),
  };
}

const closedOutcome = async (): Promise<WorkOutcome> => ({
  ok: false,
  stale: false,
  error: "No Work is open: pick a document or a file",
});
const closedSnapshot: WorkState<never> = { value: undefined, error: null, loading: false };
const closedWork = {
  key: null,
  get: () => closedSnapshot,
  subscribe: () => () => {},
  start: () => undefined,
  apply: closedOutcome,
  restore: closedOutcome,
  undo: closedOutcome,
  redo: closedOutcome,
};

/**
 * A tool's Work at a binding (ADR 0067, Contract 3; Seam 2): the host's snapshot `{ doc, revision, seq }`,
 * kept current by the tab's feed via canonical `feedDep.work` and read again after a gap.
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
    [address, tool.schema, ports.feed, ports.client],
  );
  useEffect(() => work.start(), [work]);
  const { value, error, loading } = useSyncExternalStore(work.subscribe, work.get, work.get);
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
