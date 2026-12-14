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
import { createLiveRead, mountable } from "./live-read";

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
export function openWork<TSchema extends z.ZodType>(
  key: WorkKey,
  schema: TSchema,
  { feed: source, client }: WorkPorts,
) {
  type Doc = z.infer<TSchema>;
  const deps = [feedDep.work(workKey(key))];
  const input = { params: { route: key.route }, query: workQuery(key) };

  let written: Promise<unknown> = Promise.resolve();
  let latestHeld: Held<Doc> | undefined;

  const engine = createLiveRead<WorkState<Doc>>({
    initial: { value: undefined, error: null, loading: true },
    source,
    isStale: (state, fact: FeedFact) =>
      staleUnder({ seq: state.value?.seq ?? -1, deps }, fact) &&
      (fact.event.kind !== "work" || fact.event.revision !== state.value?.revision),
    project: (state, loading) => (state.loading === loading ? state : { ...state, loading }),
    isAuthoritative: (state) => state.error === null,
    async fetch(signal, _startedSeq, current) {
      try {
        const response = await client.response("work.get", input, { signal });
        if (!response.ok) throw Error(`Work read refused (${response.status})`);
        const view = viewSchema.parse(await response.json());
        const value = { doc: schema.parse(view.doc), revision: view.revision, seq: view.seq };
        if (!signal.aborted) latestHeld = value;
        return { value, error: null, loading: false };
      } catch (error: unknown) {
        if (signal.aborted) throw error;
        return {
          value: current.value,
          error: error instanceof Error ? error.message : String(error),
          loading: false,
        };
      }
    },
  });

  const write = <R>(
    send: (
      held: Held<Doc> | undefined,
    ) => Promise<{ readonly result: R; readonly value?: Held<Doc>; readonly reload?: boolean }>,
  ): Promise<R> => {
    const release = engine.hold();
    const sent = written.then(() => send(latestHeld));
    written = sent
      .then(
        (answer) => {
          if (answer.value !== undefined) {
            latestHeld = answer.value;
            engine.commit({ value: answer.value, error: null, loading: false });
          } else if (answer.reload) engine.invalidate();
        },
        () => undefined,
      )
      .finally(release);
    return written.then(() => sent).then((answer) => answer.result);
  };

  const adopt = (held: Held<Doc>, result: RouteStateWriteResult) => {
    if (!result.ok) {
      const stale = "code" in result && result.code === "stale_revision";
      return { result: { ok: false as const, stale, error: refusalText(result) }, reload: stale };
    }
    const doc = schema.safeParse(result.doc);
    return {
      result: { ok: true as const, revision: result.revision },
      ...(doc.success
        ? { value: { ...held, doc: doc.data, revision: result.revision } }
        : { reload: true }),
    };
  };

  const unloaded = { result: { ok: false as const, stale: false, error: "Work is not loaded" } };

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
    get: engine.get,
    subscribe: engine.subscribe,
    start: engine.start,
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
        // Keep `held` showing the checkpoint snapshot while still viewing `?at=`.
        return {
          result: result.ok
            ? { ok: true, revision: result.revision }
            : {
                ok: false,
                stale: "code" in result && result.code === "stale_revision",
                error: refusalText(result),
              },
        };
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
const loadingSnapshot: WorkState<never> = { value: undefined, error: null, loading: true };
const closedWork = {
  key: null,
  get: () => closedSnapshot,
  subscribe: () => () => {},
  mount: () => undefined,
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
  const work = useMemo(() => {
    if (!key) return closedWork;
    const capturedKey = key;
    const mounted = mountable<WorkState<z.infer<TSchema>>, ReturnType<typeof openWork<TSchema>>>(
      loadingSnapshot,
      () => openWork(capturedKey, tool.schema, ports),
    );
    const live = () => mounted.current() ?? closedWork;
    return {
      key: capturedKey,
      ...mounted,
      apply: ((p, e) => live().apply(p, e)) satisfies WorkDoor["apply"],
      restore: ((p, e) => live().restore(p, e)) satisfies WorkDoor["restore"],
      undo: () => live().undo(),
      redo: () => live().redo(),
    };
    // `address` canonically encodes `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, tool.schema, ports.feed, ports.client]);
  useEffect(() => work.mount(), [work]);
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
