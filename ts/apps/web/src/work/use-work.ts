import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  PARAMETER_VALUES_ROUTE,
  bindFile,
  bindWork,
  feedDep,
  parameterValuesWork,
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
  type WorkHandle,
  type WorkKey,
  type WorkProblem,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { feed, type FeedClient } from "./feed";
import { createLiveRead, mountable } from "./live-read";
import type { CommandOutcome } from "./use-command";

export type WorkBinding =
  | WorkKey
  | { readonly target: DocumentKey }
  | { readonly file: FileAddress }
  | null;

export function resolveWorkKey(binding: WorkBinding, route: string): WorkKey | null {
  if (binding === null) return null;
  if ("binding" in binding) return binding;
  if ("target" in binding) {
    return route === PARAMETER_VALUES_ROUTE
      ? parameterValuesWork(binding.target)
      : bindWork(route, binding.target);
  }
  return bindFile(binding.file);
}

export interface WorkTool<TSchema extends z.ZodType = z.ZodType> {
  readonly route: string;
  readonly schema: TSchema;
}

export interface CellEditOptions {
  readonly seen?: readonly WorkHandle[];
  readonly product?: string;
  readonly surface?: string;
  readonly into?: CellEditRequest["into"];
}

export type RestorePatches =
  | readonly RouteStatePatch[]
  | ((liveDoc: unknown) => readonly RouteStatePatch[]);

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
  readonly bound?: readonly { readonly key: WorkKey; readonly doc: unknown }[];
  readonly apply: (patches: readonly RouteStatePatch[], edit?: WorkEdit) => Promise<WorkOutcome>;
  readonly edit: (
    edits: readonly CellWrite[],
    label?: string,
    options?: CellEditOptions,
  ) => Promise<WorkOutcome>;
  readonly restore: (
    patches: RestorePatches,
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

interface DraftUpdate {
  readonly revision?: number;
  readonly reload?: boolean;
}

interface EditParticipant {
  readonly key: WorkKey;
  readonly handle: () => WorkHandle | null;
  readonly holdEdit: <R>(run: () => Promise<{ readonly result: R } & DraftUpdate>) => Promise<R>;
}

async function editWorks(
  works: readonly EditParticipant[],
  edits: readonly CellWrite[],
  options: CellEditOptions & { readonly label?: string; readonly surface: string },
  client: WorkPorts["client"],
): Promise<WorkOutcome> {
  const unique = new Map<string, EditParticipant>();
  for (const item of works) unique.set(workKey(item.key), item);
  const ordered = [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, item]) => item);
  const primaryAddress = works[0] ? workKey(works[0].key) : null;
  const updates = new Map<string, DraftUpdate>();
  const runInside = (index: number): Promise<WorkOutcome> => {
    const current = ordered[index];
    if (!current) {
      return (async () => {
        const seenMap = new Map<string, WorkHandle>();
        for (const item of works) {
          const held = item.handle();
          if (held) seenMap.set(workKey(held.key), held);
        }
        for (const extra of options.seen ?? []) {
          const address = workKey(extra.key);
          if (!seenMap.has(address)) seenMap.set(address, extra);
        }
        const seen = [...seenMap.values()];
        if (!seen.length) {
          return { ok: false, stale: false, error: "Work is not loaded" };
        }
        const response = await client.response("cells.edit", {
          body: {
            ...(options.product && { product: options.product }),
            ...(options.into && { into: options.into }),
            edits: [...edits],
            seen,
            meta: {
              surface: { kind: "route", id: options.surface },
              gestureId: crypto.randomUUID(),
            },
            ...(options.label && { label: options.label }),
          } satisfies CellEditRequest,
        });
        const wire: CellEditResult | null = await response.json().catch(() => null);
        if (wire?.ok) {
          for (const draft of wire.drafts) {
            updates.set(workKey(draft.key), { revision: draft.revision, reload: true });
          }
          const primary = primaryAddress ? updates.get(primaryAddress)?.revision : undefined;
          const fallback =
            wire.drafts[0]?.revision ??
            (primaryAddress ? seenMap.get(primaryAddress)?.revision : undefined) ??
            seen[0]!.revision;
          return { ok: true, revision: primary ?? fallback };
        }
        const stale = wire?.code === "stale_revision";
        if (stale) {
          for (const handle of seen) {
            updates.set(workKey(handle.key), { reload: true });
          }
        }
        return {
          ok: false,
          stale,
          error: wire?.error ?? `The edit was refused (${response.status})`,
          cells: wire?.cells ?? [],
        };
      })();
    }
    const address = workKey(current.key);
    return current.holdEdit(async () => {
      const result = await runInside(index + 1);
      return { result, ...updates.get(address) };
    });
  };
  return runInside(0);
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
  const participant: EditParticipant = {
    key,
    handle: () => (latestHeld ? { key, revision: latestHeld.revision } : null),
    holdEdit: (run) =>
      write(async (held) => {
        const answer = await run();
        if (answer.revision !== undefined && held) {
          latestHeld = { ...held, revision: answer.revision };
        }
        return { result: answer.result, reload: answer.reload };
      }),
  };

  return {
    key,
    get: engine.get,
    subscribe: engine.subscribe,
    start: engine.start,
    handle: participant.handle,
    holdEdit: participant.holdEdit,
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
    edit: (edits: readonly CellWrite[], label?: string, options?: CellEditOptions) =>
      editWorks(
        [participant],
        edits,
        {
          ...options,
          product: options?.product ?? key.route,
          surface: options?.surface ?? key.route,
          ...(label && { label }),
        },
        client,
      ),
    restore: (
      patches: RestorePatches,
      { pointId, ...edit }: Omit<WorkEdit, "kind"> & { readonly pointId: string },
    ) =>
      write<WorkOutcome>(async () => {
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
        const resolvedPatches = typeof patches === "function" ? patches(live.doc) : patches;
        const response = await client.response(
          "work.apply",
          {
            ...input,
            body: {
              ...edit,
              kind: "apply",
              patches: [...resolvedPatches],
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
        const response = await submitStep(client, key, body);
        const answer = response.answer;
        if (!answer || workKey(answer.handle.key) !== workKey(key)) return response;
        return held ? { ...adopt(held, answer), result: null } : { result: null, reload: true };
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

export interface WorkSetEntrySpec<TSchema extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly binding: WorkBinding;
  readonly route: string;
  readonly schema: TSchema;
}

type OpenedWork = ReturnType<typeof openWork<z.ZodType>>;
type WorkSetSnapshot = Readonly<Record<string, WorkState<unknown>>>;

export function openWorkSet(
  entries: readonly {
    readonly name: string;
    readonly key: WorkKey | null;
    readonly schema: z.ZodType;
  }[],
  options: { readonly product?: string; readonly surface: string },
  ports: WorkPorts,
) {
  const byAddress = new Map<string, OpenedWork>();
  const byName = new Map<string, OpenedWork | null>();
  for (const entry of entries) {
    if (!entry.key) {
      byName.set(entry.name, null);
      continue;
    }
    const address = workKey(entry.key);
    let opened = byAddress.get(address);
    if (!opened) {
      opened = openWork(entry.key, entry.schema, ports);
      byAddress.set(address, opened);
    }
    byName.set(entry.name, opened);
  }
  const openedList = [...byAddress.values()];
  const buildSnapshot = (): WorkSetSnapshot => {
    const out: Record<string, WorkState<unknown>> = {};
    for (const entry of entries) {
      const opened = byName.get(entry.name);
      out[entry.name] = opened ? opened.get() : closedSnapshot;
    }
    return out;
  };
  let snapshot = buildSnapshot();
  const listeners = new Set<() => void>();
  const notify = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };
  return {
    get: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start: () => {
      const cleanups = openedList.map((item) => {
        const unsub = item.subscribe(notify);
        const stop = item.start();
        return () => {
          stop();
          unsub();
        };
      });
      notify();
      return () => {
        for (const cleanup of cleanups) cleanup();
      };
    },
    of: (name: string) => byName.get(name) ?? null,
    seen: (): WorkHandle[] =>
      openedList.flatMap((item) => {
        const held = item.handle();
        return held ? [held] : [];
      }),
    edit: (edits: readonly CellWrite[], label?: string, editOptions?: CellEditOptions) => {
      if (!openedList.length) return closedOutcome();
      return editWorks(
        openedList,
        edits,
        {
          ...editOptions,
          product: editOptions?.product ?? options.product,
          surface: editOptions?.surface ?? options.surface,
          ...(label && { label }),
        },
        ports.client,
      );
    },
  };
}

export interface BoundWorkHandle<TDoc = unknown> extends WorkDoor {
  readonly name: string;
  readonly doc: TDoc | undefined;
  readonly problems: readonly WorkProblem[];
  readonly seq: number | undefined;
  readonly save: (
    send: () => Promise<CommandOutcome>,
    landed: (doc: TDoc) => void,
  ) => Promise<CommandOutcome>;
}

export function useWorks(
  specs: readonly WorkSetEntrySpec[],
  options: { readonly product?: string; readonly surface: string },
  ports: WorkPorts = { feed, client: peClient },
) {
  const resolved = specs.map((spec) => ({
    name: spec.name,
    key: resolveWorkKey(spec.binding, spec.route),
    schema: spec.schema,
  }));
  const signature = resolved
    .map((entry) => `${entry.name}=${entry.key ? workKey(entry.key) : ""}`)
    .join("|");
  const initialSnapshot = useMemo<WorkSetSnapshot>(() => {
    const out: Record<string, WorkState<unknown>> = {};
    for (const entry of resolved) out[entry.name] = entry.key ? loadingSnapshot : closedSnapshot;
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
  const mounted = useMemo(() => {
    const captured = resolved;
    const set = mountable<WorkSetSnapshot, ReturnType<typeof openWorkSet>>(initialSnapshot, () =>
      openWorkSet(captured, options, ports),
    );
    const live = () => set.current();
    const edit: WorkDoor["edit"] = (edits, label, editOptions) =>
      live()?.edit(edits, label, editOptions) ?? closedOutcome();
    const of = (name: string) => live()?.of(name) ?? null;
    return { set, edit, of, resolved: captured };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, options.product, options.surface, ports.feed, ports.client]);
  useEffect(() => mounted.set.mount(), [mounted]);
  const snapshots = useSyncExternalStore(mounted.set.subscribe, mounted.set.get, mounted.set.get);

  const bound = useMemo(() => {
    const out: { readonly key: WorkKey; readonly doc: unknown }[] = [];
    const seen = new Set<string>();
    for (const entry of mounted.resolved) {
      if (!entry.key) continue;
      const address = workKey(entry.key);
      if (seen.has(address)) continue;
      seen.add(address);
      out.push({ key: entry.key, doc: snapshots[entry.name]?.value?.doc });
    }
    return out;
  }, [mounted, snapshots]);

  const keys = useMemo(() => bound.map((entry) => entry.key), [bound]);

  const entries: BoundWorkHandle[] = mounted.resolved.map((entry) => {
    const state = snapshots[entry.name] ?? closedSnapshot;
    return {
      name: entry.name,
      key: entry.key,
      doc: state.value?.doc,
      problems: state.value?.problems ?? [],
      revision: state.value?.revision,
      seq: state.value?.seq,
      loading: state.loading,
      error: state.error,
      bound,
      apply: (patches, edit) => mounted.of(entry.name)?.apply(patches, edit) ?? closedOutcome(),
      edit: mounted.edit,
      restore: (patches, edit) => mounted.of(entry.name)?.restore(patches, edit) ?? closedOutcome(),
      step: (request) =>
        mounted.of(entry.name)?.step(request) ?? Promise.resolve("No Work is open"),
      save: (send, landed) => {
        const live = mounted.of(entry.name);
        return live ? live.save(send, landed) : send();
      },
    };
  });

  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry])) as Readonly<
    Record<string, BoundWorkHandle>
  >;

  return { entries, byName, keys, bound, edit: mounted.edit };
}

export function useWork<TSchema extends z.ZodType>(
  binding: WorkBinding,
  tool: WorkTool<TSchema>,
  ports: WorkPorts = { feed, client: peClient },
) {
  const key = resolveWorkKey(binding, tool.route);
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
      apply: ((p, e) => live().apply(p, e)) as WorkDoor["apply"],
      edit: ((edits, label, options) => live().edit(edits, label, options)) as WorkDoor["edit"],
      restore: ((p, e) => live().restore(p, e)) as WorkDoor["restore"],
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
