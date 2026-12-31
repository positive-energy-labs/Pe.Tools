import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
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
import type { WorkOutcome } from "@pe/ui/parameters";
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
  if (!binding) return null;
  if ("binding" in binding) return binding;
  if ("file" in binding) return bindFile(binding.file);
  return route === PARAMETER_VALUES_ROUTE
    ? parameterValuesWork(binding.target)
    : bindWork(route, binding.target);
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
  readonly partial?: true;
}
export type RestorePatches =
  | readonly RouteStatePatch[]
  | ((liveDoc: unknown) => readonly RouteStatePatch[]);
export type { WorkOutcome } from "@pe/ui/parameters";
type WorkEdit = {
  readonly label?: string;
  readonly meta?: JsonValue;
  readonly kind?: "apply" | "restore";
};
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
type Held<T> = {
  readonly doc: T;
  readonly problems: readonly WorkProblem[];
  readonly revision: number;
  readonly seq: number;
};
type WorkState<T> = {
  readonly value: Held<T> | undefined;
  readonly error: string | null;
  readonly loading: boolean;
};
const STALE = "This changed while you were working. Review the updated values, then try again.";
export const staleText = (code: unknown, text: string) =>
  code === "stale_revision" || code === "action.stale_revision" ? STALE : text;
type WorkPorts = { readonly feed: FeedClient; readonly client: Pick<typeof peClient, "response"> };
type DraftUpdate = { readonly revision?: number; readonly reload?: boolean };
type EditParticipant = {
  readonly key: WorkKey;
  readonly handle: () => WorkHandle | null;
  readonly holdEdit: <R>(run: () => Promise<{ readonly result: R } & DraftUpdate>) => Promise<R>;
};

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
  const stale = !answer.ok && "code" in answer && answer.code === "stale_revision";
  return answer.ok
    ? { result: null, answer }
    : { result: stale ? STALE : refusalText(answer), reload: stale };
}

async function editWorks(
  works: readonly EditParticipant[],
  edits: readonly CellWrite[],
  options: CellEditOptions & { readonly label?: string; readonly surface: string },
  client: WorkPorts["client"],
): Promise<WorkOutcome> {
  const ordered = [...new Map(works.map((item) => [workKey(item.key), item] as const)).entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, item]) => item);
  const primaryAddress = works[0] ? workKey(works[0].key) : null;
  const updates = new Map<string, DraftUpdate>();
  const submit = async (): Promise<WorkOutcome> => {
    const seenMap = new Map<string, WorkHandle>();
    for (const item of works) {
      const held = item.handle();
      if (held) seenMap.set(workKey(held.key), held);
    }
    for (const extra of options.seen ?? []) {
      const addr = workKey(extra.key);
      if (!seenMap.has(addr)) seenMap.set(addr, extra);
    }
    const seen = [...seenMap.values()];
    if (!seen.length) return { ok: false, stale: false, error: "Work is not loaded" };
    const response = await client.response("cells.edit", {
      body: {
        ...(options.product && { product: options.product }),
        ...(options.into && { into: options.into }),
        ...(options.partial && { partial: options.partial }),
        edits: [...edits],
        seen,
        meta: { surface: { kind: "route", id: options.surface }, gestureId: crypto.randomUUID() },
        ...(options.label && { label: options.label }),
      } satisfies CellEditRequest,
    });
    const wire: CellEditResult | null = await response.json().catch(() => null);
    if (wire?.ok) {
      for (const d of wire.drafts)
        updates.set(workKey(d.key), { revision: d.revision, reload: true });
      const primary = primaryAddress ? updates.get(primaryAddress)?.revision : undefined;
      return {
        ok: true,
        revision:
          primary ??
          wire.drafts[0]?.revision ??
          (primaryAddress ? seenMap.get(primaryAddress)?.revision : undefined) ??
          seen[0]!.revision,
        ...(wire.cells?.length && { cells: wire.cells }),
      };
    }
    const stale = wire?.code === "stale_revision";
    if (stale) for (const h of seen) updates.set(workKey(h.key), { reload: true });
    return {
      ok: false,
      stale,
      error: staleText(wire?.code, wire?.error ?? `The edit was refused (${response.status})`),
      cells: stale ? [] : (wire?.cells ?? []),
    };
  };
  const runInside = (index: number): Promise<WorkOutcome> => {
    const current = ordered[index];
    if (!current) return submit();
    const address = workKey(current.key);
    return current.holdEdit(async () => ({
      result: await runInside(index + 1),
      ...updates.get(address),
    }));
  };
  return runInside(0);
}

const outcomeOf = (result: RouteStateWriteResult): WorkOutcome =>
  result.ok
    ? { ok: true, revision: result.revision }
    : {
        ok: false,
        stale: "code" in result && result.code === "stale_revision",
        error: staleText("code" in result && result.code, refusalText(result)),
      };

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
  let queued = 0;
  let failedEdit = "";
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
    eager = false,
  ): Promise<R> => {
    queued += 1;
    const release = engine.hold();
    if (eager) engine.invalidate();
    const sent = written.then(() => send(latestHeld));
    written = sent
      .then(
        (answer) => {
          const res = answer.result as WorkOutcome | undefined;
          if (res?.ok === false) failedEdit = res.cells?.[0]?.reason ?? res.error;
          if (answer.value !== undefined) {
            latestHeld = answer.value;
            engine.commit({ value: answer.value, error: null, loading: false });
          } else if (answer.reload) engine.invalidate();
        },
        () => undefined,
      )
      .finally(() => {
        queued -= 1;
        if (queued === 0) failedEdit = "";
        release();
      });
    return written.then(() => sent).then((answer) => answer.result);
  };
  const adopt = (held: Held<Doc>, result: RouteStateWriteResult) => {
    const outcome = outcomeOf(result);
    if (!result.ok) return { result: outcome, reload: !outcome.ok && outcome.stale };
    const doc = schema.safeParse(result.doc);
    return {
      result: outcome,
      ...(doc.success
        ? {
            value: { ...held, doc: doc.data, problems: result.problems, revision: result.revision },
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
        if (answer.revision !== undefined && held)
          latestHeld = { ...held, revision: answer.revision };
        return { result: answer.result, reload: answer.reload };
      }, true),
  };
  const sendApply = (
    patches: readonly RouteStatePatch[],
    expectedRevision: number,
    edit: WorkEdit,
    headers?: { headers: Record<string, string> },
  ) =>
    client
      .response(
        "work.apply",
        {
          ...input,
          body: { ...edit, patches: [...patches], expectedRevision, press: crypto.randomUUID() },
        },
        headers,
      )
      .then(writeResult);
  return {
    key,
    get: engine.get,
    subscribe: engine.subscribe,
    start: engine.start,
    handle: participant.handle,
    holdEdit: participant.holdEdit,
    apply: (patches: readonly RouteStatePatch[], edit: WorkEdit = {}) =>
      write<WorkOutcome>(async (held) =>
        held ? adopt(held, await sendApply(patches, held.revision, edit)) : unloaded,
      ),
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
        const headers = { headers: { "x-pe-history-restore": pointId } };
        const liveRes = await client.response("work.get", input, headers);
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
        const list = typeof patches === "function" ? patches(live.doc) : patches;
        return {
          result: outcomeOf(
            await sendApply(list, live.revision, { ...edit, kind: "apply" }, headers),
          ),
        };
      }),
    step: (body: WorkStepRequest) =>
      write<string | null>(async (held) => {
        const response = await submitStep(client, key, body);
        const answer = response.answer;
        if (!answer || workKey(answer.handle.key) !== workKey(key)) return response;
        return held ? { ...adopt(held, answer), result: null } : { result: null, reload: true };
      }),
    save: (send: (revision?: number) => Promise<CommandOutcome>, landed: (doc: Doc) => void) =>
      write<CommandOutcome>(async (held) => {
        if (failedEdit) return { result: { kind: "failed", id: "", error: failedEdit } };
        const result = await send(held?.revision);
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
  for (const e of entries) {
    const addr = e.key && workKey(e.key);
    const opened = addr ? (byAddress.get(addr) ?? openWork(e.key!, e.schema, ports)) : null;
    if (addr && opened) byAddress.set(addr, opened);
    byName.set(e.name, opened);
  }
  const openedList = [...byAddress.values()];
  const buildSnapshot = (): WorkSetSnapshot =>
    Object.fromEntries(entries.map((e) => [e.name, byName.get(e.name)?.get() ?? closedSnapshot]));
  let snapshot = buildSnapshot();
  const listeners = new Set<() => void>();
  const notify = () => ((snapshot = buildSnapshot()), listeners.forEach((l) => l()));
  return {
    get: () => snapshot,
    subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    start: () => {
      const stops = openedList.map((item) => {
        const unsub = item.subscribe(notify);
        const stop = item.start();
        return () => (stop(), unsub());
      });
      notify();
      return () => stops.forEach((s) => s());
    },
    of: (name: string) => byName.get(name) ?? null,
    seen: (): WorkHandle[] => openedList.flatMap((item) => item.handle() ?? []),
    edit: (edits: readonly CellWrite[], label?: string, opts?: CellEditOptions) =>
      openedList.length
        ? editWorks(
            openedList,
            edits,
            {
              ...opts,
              product: opts?.product ?? options.product,
              surface: opts?.surface ?? options.surface,
              ...(label && { label }),
            },
            ports.client,
          )
        : closedOutcome(),
  };
}

export interface BoundWorkHandle<TDoc = unknown> extends WorkDoor {
  readonly name: string;
  readonly doc: TDoc | undefined;
  readonly problems: readonly WorkProblem[];
  readonly seq: number | undefined;
  readonly save: (
    send: (revision?: number) => Promise<CommandOutcome>,
    landed: (doc: TDoc) => void,
  ) => Promise<CommandOutcome>;
}

export function useWorks(
  specs: readonly WorkSetEntrySpec[],
  options: { readonly product?: string; readonly surface: string },
  ports: WorkPorts = { feed, client: peClient },
) {
  const resolved = specs.map((s) => ({
    name: s.name,
    key: resolveWorkKey(s.binding, s.route),
    schema: s.schema,
  }));
  const cacheKey = `${resolved.map((e) => `${e.name}=${e.key ? workKey(e.key) : ""}`).join("|")}|${options.product ?? ""}|${options.surface}`;
  const cache = useRef<{
    cacheKey: string;
    feed: FeedClient;
    client: WorkPorts["client"];
    set: ReturnType<typeof mountable<WorkSetSnapshot, ReturnType<typeof openWorkSet>>>;
    resolved: typeof resolved;
  } | null>(null);
  if (
    cache.current?.cacheKey !== cacheKey ||
    cache.current.feed !== ports.feed ||
    cache.current.client !== ports.client
  ) {
    const initial: WorkSetSnapshot = Object.fromEntries(
      resolved.map((e) => [e.name, e.key ? loadingSnapshot : closedSnapshot]),
    );
    cache.current = {
      cacheKey,
      feed: ports.feed,
      client: ports.client,
      set: mountable(initial, () => openWorkSet(resolved, options, ports)),
      resolved,
    };
  }
  const { set, resolved: active } = cache.current;
  useEffect(() => set.mount(), [set]);
  const snapshots = useSyncExternalStore(set.subscribe, set.get, set.get);
  const edit: WorkDoor["edit"] = (edits, label, opts) =>
    set.current()?.edit(edits, label, opts) ?? closedOutcome();
  const bound = useMemo(
    () => [
      ...new Map(
        active.flatMap((e) =>
          e.key
            ? [[workKey(e.key), { key: e.key, doc: snapshots[e.name]?.value?.doc }] as const]
            : [],
        ),
      ).values(),
    ],
    [active, snapshots],
  );
  const keys = useMemo(() => bound.map((e) => e.key), [bound]);
  const entries: BoundWorkHandle[] = active.map((e) => {
    const { value, loading, error } = snapshots[e.name] ?? closedSnapshot;
    const live = () => set.current()?.of(e.name) ?? null;
    return {
      name: e.name,
      key: e.key,
      doc: value?.doc,
      problems: value?.problems ?? [],
      revision: value?.revision,
      seq: value?.seq,
      loading,
      error,
      bound,
      apply: (patches, opts) => live()?.apply(patches, opts) ?? closedOutcome(),
      edit,
      restore: (patches, opts) => live()?.restore(patches, opts) ?? closedOutcome(),
      step: (req) => live()?.step(req) ?? Promise.resolve("No Work is open"),
      save: (send, landed) => live()?.save(send, landed) ?? send(),
    };
  });
  return {
    entries,
    byName: Object.fromEntries(entries.map((e) => [e.name, e])) as Readonly<
      Record<string, BoundWorkHandle>
    >,
    keys,
    bound,
    edit,
  };
}

export function typedWorkHandle<TDoc>(handle: BoundWorkHandle): BoundWorkHandle<TDoc> {
  return {
    ...handle,
    doc: handle.doc as TDoc | undefined,
    save: (send, landed) => handle.save(send, (doc) => landed(doc as TDoc)),
  };
}

export function useWork<TSchema extends z.ZodType>(
  binding: WorkBinding,
  tool: WorkTool<TSchema>,
  ports: WorkPorts = { feed, client: peClient },
): BoundWorkHandle<z.infer<TSchema>> {
  const { entries } = useWorks(
    [{ name: "work", binding, route: tool.route, schema: tool.schema }],
    { product: tool.route, surface: tool.route },
    ports,
  );
  return typedWorkHandle<z.infer<TSchema>>(entries[0]!);
}
