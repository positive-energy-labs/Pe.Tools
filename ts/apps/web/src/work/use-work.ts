import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  bindFile,
  bindWork,
  feedDep,
  refusalText,
  staleUnder,
  workKey,
  workProblemSchema,
  workQuery,
  type WorkStepRequest,
  type CellEditRequest,
  type CellEditResult,
  type CellRefusal,
  type CellWrite,
  type DocumentKey,
  type FeedFact,
  type FileAddress,
  type JsonValue,
  type RouteStatePatch,
  type RouteStateWriteResult,
  type WorkKey,
  type WorkProblem,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { feed, type FeedClient } from "./feed";
import { createLiveRead, mountable } from "./live-read";
import type { CommandOutcome } from "./use-command";

export type WorkBinding = { readonly target: DocumentKey } | { readonly file: FileAddress } | null;

export interface WorkTool<TSchema extends z.ZodType = z.ZodType> {
  readonly route: string;
  readonly schema: TSchema;
}

export type WorkOutcome =
  | { readonly ok: true; readonly revision: number }
  | {
      readonly ok: false;
      readonly stale: boolean;
      readonly error: string;
      readonly cells?: readonly CellRefusal[];
    };

interface WorkEdit {
  readonly label?: string;
  readonly meta?: JsonValue;
  readonly kind?: "apply" | "restore";
}

export interface WorkDoor {
  readonly key: WorkKey | null;
  readonly doc: unknown;
  readonly revision: number | undefined;
  readonly loading: boolean;
  readonly error: string | null;
  readonly apply: (patches: readonly RouteStatePatch[], edit?: WorkEdit) => Promise<WorkOutcome>;
  readonly edit: (edits: readonly CellWrite[], label?: string) => Promise<WorkOutcome>;
  readonly restore: (
    patches: readonly RouteStatePatch[],
    edit: Omit<WorkEdit, "kind"> & { readonly pointId: string },
  ) => Promise<WorkOutcome>;
  readonly step: (request: WorkStepRequest) => Promise<string | null>;
}

interface Held<T> {
  readonly doc: T;
  readonly problems: readonly WorkProblem[];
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

const viewSchema = z.object({
  doc: z.unknown(),
  problems: z.array(workProblemSchema),
  revision: z.number(),
  seq: z.number(),
});

async function writeResult(response: Response): Promise<RouteStateWriteResult> {
  const wire = await response.json().catch(() => null);
  const result = response.ok ? wire : wire?.error?.details;
  if (typeof result?.ok === "boolean") return result;
  const error =
    typeof wire?.error === "string"
      ? wire.error
      : (wire?.error?.message ?? `Work write failed (${response.status})`);
  return { ok: false, kind: "error", error, hint: "Read the Work again before retrying" };
}

export async function submitStep(client: WorkPorts["client"], key: WorkKey, body: WorkStepRequest) {
  const response = await client.response("work.history", {
    params: { route: key.route },
    query: workQuery(key),
    body,
  });
  if (response.ok && "homeWrite" in body.expected) {
    const wire = await response.json();
    return { result: wire?.ok === false ? String(wire.error) : null };
  }
  const answer = await writeResult(response);
  return answer.ok
    ? { result: null, answer }
    : { result: refusalText(answer), reload: "code" in answer && answer.code === "stale_revision" };
}

export function openWork<TSchema extends z.ZodType>(
  key: WorkKey,
  schema: TSchema,
  { feed: source, client }: WorkPorts,
) {
  type Doc = z.infer<TSchema>;
  const deps = [feedDep.work(workKey(key))];
  const input = { params: { route: key.route }, query: workQuery(key) };

  const read = async (signal?: AbortSignal): Promise<Held<Doc>> => {
    const response = await client.response("work.get", input, { signal });
    if (!response.ok) throw Error(`Work read refused (${response.status})`);
    const view = viewSchema.parse(await response.json());
    return { ...view, doc: schema.parse(view.doc) };
  };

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
        const value = await read(signal);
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
        ? {
            value: {
              ...held,
              doc: doc.data,
              problems: result.problems,
              revision: result.revision,
            },
          }
        : { reload: true }),
    };
  };

  const unloaded = { result: { ok: false as const, stale: false, error: "Work is not loaded" } };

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
    edit: (edits: readonly CellWrite[], label?: string) =>
      write<WorkOutcome>(async (held) => {
        if (!held) return unloaded;
        const response = await client.response("cells.edit", {
          body: {
            product: key.route,
            edits: [...edits],
            seen: [{ key, revision: held.revision }],
            meta: {
              surface: { kind: "route", id: key.route },
              gestureId: crypto.randomUUID(),
            },
            ...(label && { label }),
          } satisfies CellEditRequest,
        });
        const wire: CellEditResult | null = await response.json().catch(() => null);
        if (wire?.ok) {
          const mine = wire.drafts.find((draft) => workKey(draft.key) === workKey(key));
          return {
            result: { ok: true, revision: mine?.revision ?? held.revision },
            reload: true,
          };
        }
        const stale = wire?.code === "stale_revision";
        return {
          result: {
            ok: false,
            stale,
            error: wire?.error ?? `The edit was refused (${response.status})`,
            cells: wire?.cells ?? [],
          },
          reload: stale,
        };
      }),
    restore: (
      patches: readonly RouteStatePatch[],
      { pointId, ...edit }: Omit<WorkEdit, "kind"> & { readonly pointId: string },
    ) =>
      write<WorkOutcome>(async (held) => {
        if (!held) return unloaded;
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
    step: (body: WorkStepRequest) =>
      write<string | null>(async (held) => {
        if (!held) return { result: unloaded.result.error };
        const response = await submitStep(client, key, body);
        const answer = response.answer;
        if (!answer || workKey(answer.handle.key) !== workKey(key)) return response;
        return { ...adopt(held, answer), result: null };
      }),
    save: (send: () => Promise<CommandOutcome>, landed: (doc: Doc) => void) =>
      write<CommandOutcome>(async () => {
        const result = await send();
        const value = result.kind === "done" && (await read().catch(() => null));
        if (!value) return { result, reload: true };
        landed(value.doc);
        return { result, value };
      }),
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
  edit: closedOutcome,
  restore: closedOutcome,
  step: async (_body: WorkStepRequest) => "No Work is open",
  save: (send: () => Promise<CommandOutcome>) => send(),
};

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
      edit: ((edits, label) => live().edit(edits, label)) satisfies WorkDoor["edit"],
      restore: ((p, e) => live().restore(p, e)) satisfies WorkDoor["restore"],
      step: (request: WorkStepRequest) => live().step(request),
      save: (send: () => Promise<CommandOutcome>, landed: (doc: z.infer<TSchema>) => void) =>
        live().save(send, landed),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, tool.schema, ports.feed, ports.client]);
  useEffect(() => work.mount(), [work]);
  const { value, error, loading } = useSyncExternalStore(work.subscribe, work.get, work.get);
  return {
    key: work.key,
    doc: value?.doc,
    problems: value?.problems ?? [],
    revision: value?.revision,
    seq: value?.seq,
    loading,
    error,
    apply: work.apply,
    edit: work.edit,
    restore: work.restore,
    step: work.step,
    save: work.save,
  };
}
