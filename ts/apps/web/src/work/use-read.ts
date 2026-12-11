import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  canonicalRouteInput,
  feedDepSchema,
  staleUnder,
  statelessReadResponse,
  readWorks,
  type ExecutionTarget,
  type FeedDep,
  type FeedFact,
  type Immutable,
  type RanOn,
  type ReadingState,
} from "@pe/host-contracts/agent";
import type { HostRead } from "@pe/host-contracts/agent/route";
import { peClient } from "#/host/pe-client";
import { readableRefusal } from "#/route/readable-refusal";
import { feed, type FeedClient } from "./feed";

export interface ReadResult<T> {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: T | undefined;
  readonly seq: number | undefined;
  readonly deps: readonly FeedDep[];
  readonly ranOn: RanOn | undefined;
  readonly evaluation: string | undefined;
  readonly error: string | null;
  readonly refresh: () => void;
}

/** A read passed to `useRead`: a declared `HostRead`, a `{ key, data }` value contract, or a read key string. */
export type ReadDescriptor<T> =
  | HostRead
  | { readonly key: string; readonly data: z.ZodType<T> }
  | string;

export interface ReadOptions<T = unknown> {
  readonly target?: ExecutionTarget | null;
  readonly fixture?: string | null;
  readonly schema?: z.ZodType<T>;
  readonly feed?: FeedClient;
  readonly client?: Pick<typeof peClient, "response">;
}

interface ReadState<T> {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: T | undefined;
  readonly seq: number | undefined;
  readonly deps: readonly FeedDep[];
  readonly ranOn: RanOn | undefined;
  readonly evaluation: string | undefined;
  readonly error: string | null;
}

const EMPTY_DEPS: readonly FeedDep[] = [];
const IDLE_STATE: ReadState<never> = {
  status: "idle",
  data: undefined,
  seq: undefined,
  deps: EMPTY_DEPS,
  ranOn: undefined,
  evaluation: undefined,
  error: null,
};

const refreshDetailsSchema = z.object({
  seq: z.number().int().nonnegative(),
  deps: z.array(feedDepSchema),
});

class RefreshRefusal extends Error {
  constructor(
    message: string,
    readonly seq: number,
    readonly deps: readonly FeedDep[],
  ) {
    super(message);
  }
}

const isHostRead = (read: ReadDescriptor<unknown>): read is HostRead =>
  typeof read === "object" && "output" in read && "source" in read;

const readKeyOf = (read: ReadDescriptor<unknown>): string =>
  typeof read === "string" ? read : read.key;

const normalizeTarget = (target: ExecutionTarget | null | undefined): ExecutionTarget | null =>
  target?.kind === "document" ? { kind: "document", key: target.key } : (target ?? null);

const builtRequestSchema = z.object({
  read: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});

async function fetchStateless<T>(
  read: ReadDescriptor<T>,
  args: Record<string, unknown>,
  options: {
    readonly target: ExecutionTarget | null;
    readonly fixture: string | null;
    readonly schema?: z.ZodType<T>;
    readonly client: Pick<typeof peClient, "response">;
  },
  signal: AbortSignal,
): Promise<{
  readonly data: T;
  readonly seq: number;
  readonly deps: readonly FeedDep[];
  readonly ranOn: RanOn;
  readonly evaluation: string;
}> {
  if (isHostRead(read)) {
    if (options.fixture !== null && read.source.provide) {
      const answer = read.output.parse(
        await read.source.provide(options.fixture, read.input.parse(args)),
      );
      return {
        data: answer.value as T,
        seq: answer.seq,
        deps: answer.deps,
        ranOn: answer.ranOn,
        evaluation: answer.evaluation,
      };
    }
    const parsedArgs = z.record(z.string(), z.unknown()).parse(read.input.parse(args));
    const picked: ExecutionTarget = options.target ?? { kind: "host" };
    const built = builtRequestSchema.parse(
      (read.request ?? (() => ({ read: read.key })))(parsedArgs, picked),
    );
    const body = {
      read: built.read ?? read.key,
      args: {
        ...parsedArgs,
        target: normalizeTarget(picked),
        ...(built.args ?? {}),
      },
    };
    const raw = await postReadsValue(options.client, read.key, body, signal);
    const answer = read.output.parse(raw);
    return {
      data: answer.value as T,
      seq: answer.seq,
      deps: answer.deps,
      ranOn: answer.ranOn,
      evaluation: answer.evaluation,
    };
  }
  const key = readKeyOf(read);
  const body = {
    read: key,
    args: options.target ? { ...args, target: normalizeTarget(options.target) } : args,
  };
  const raw = await postReadsValue(options.client, key, body, signal);
  const decoder =
    typeof read === "object"
      ? statelessReadResponse(read.data)
      : statelessReadResponse(options.schema ?? z.unknown());
  const answer = decoder.parse(raw);
  return {
    data: answer.value as T,
    seq: answer.seq,
    deps: answer.deps,
    ranOn: answer.ranOn,
    evaluation: answer.evaluation,
  };
}

async function postReadsValue(
  client: Pick<typeof peClient, "response">,
  key: string,
  body: { readonly read: string; readonly args: Record<string, unknown> },
  signal: AbortSignal,
): Promise<unknown> {
  const response = await client.response("reads.value", { body }, { signal });
  if (response.ok) return response.json();
  const raw = await response.json().catch(() => null);
  const fallback = `Reading ${key} refused (${response.status})`;
  const rawMessage =
    typeof raw?.message === "string"
      ? raw.message
      : typeof raw?.error?.message === "string"
        ? raw.error.message
        : typeof raw?.error === "string"
          ? raw.error
          : fallback;
  const text = readableRefusal(rawMessage, fallback);
  if (response.status === 409) {
    const details = refreshDetailsSchema.safeParse(raw?.read);
    if (details.success) throw new RefreshRefusal(text, details.data.seq, details.data.deps);
  }
  throw Error(text);
}

/**
 * Stateless read hook (Seam 1): POST `/pe/reads/value` -> `{ value, seq, deps, ranOn, evaluation }`.
 * Staleness is driven strictly by `staleUnder(held, fact)` (`fact.seq > held.seq && held.deps.includes(fact.event.dep)`)
 * and feed `gap` => re-read all. Null `args` stays idle and subscribes to nothing.
 */
export function useRead<T>(
  read: ReadDescriptor<T>,
  args: Readonly<Record<string, unknown>> | null,
  options: ReadOptions<T> = {},
): ReadResult<T> {
  const source = options.feed ?? feed;
  const client = options.client ?? peClient;
  const target = options.target ?? null;
  const fixture = options.fixture ?? null;
  const key = readKeyOf(read);
  const signature = useMemo(
    () =>
      args === null
        ? null
        : canonicalRouteInput({
            read: key,
            args,
            target: normalizeTarget(target),
            fixture,
          }),
    [key, args, target, fixture],
  );
  const latest = useRef({ read, args, target, fixture, schema: options.schema, client });
  latest.current = { read, args, target, fixture, schema: options.schema, client };

  const store = useMemo(() => {
    let state: ReadState<T> =
      signature === null ? IDLE_STATE : { ...IDLE_STATE, status: "loading" };
    const listeners = new Set<() => void>();
    let inflight: AbortController | null = null;
    let arrived: FeedFact[] = [];
    let missed = false;
    let failedAtSeq: number | null = null;

    const publish = (next: ReadState<T>) => {
      state = next;
      for (const listener of listeners) listener();
    };

    const isStale = (held: ReadState<T>, fact: FeedFact): boolean =>
      held.seq !== undefined
        ? staleUnder({ seq: held.seq, deps: held.deps }, fact)
        : failedAtSeq !== null && fact.seq > failedAtSeq;

    const settle = (next: ReadState<T>) => {
      inflight = null;
      const again = missed || arrived.some((fact) => isStale(next, fact));
      arrived = [];
      missed = false;
      publish(again ? { ...next, status: "loading" } : next);
      if (again) load();
    };

    const load = () => {
      if (signature === null) return;
      inflight?.abort();
      const controller = (inflight = new AbortController());
      if (state.status !== "loading") publish({ ...state, status: "loading", error: null });
      const current = latest.current;
      const isFixture =
        current.fixture !== null &&
        isHostRead(current.read) &&
        Boolean(current.read.source.provide);
      const wait = isFixture ? Promise.resolve() : source.ready();
      let startedSeq = 0;
      void wait
        .then(() => {
          startedSeq = source.seq ?? 0;
          return fetchStateless<T>(
            current.read,
            { ...(current.args ?? {}) },
            {
              target: current.target,
              fixture: current.fixture,
              schema: current.schema,
              client: current.client,
            },
            controller.signal,
          );
        })
        .then(
          (answer) => {
            if (controller.signal.aborted) return;
            failedAtSeq = null;
            settle({
              status: "ready",
              data: answer.data,
              seq: answer.seq,
              deps: answer.deps,
              ranOn: answer.ranOn,
              evaluation: answer.evaluation,
              error: null,
            });
          },
          (error: unknown) => {
            if (controller.signal.aborted) return;
            if (error instanceof RefreshRefusal) {
              failedAtSeq = null;
              settle({
                ...state,
                status: "error",
                seq: error.seq,
                deps: error.deps,
                error: error.message,
              });
              return;
            }
            if (state.seq === undefined) failedAtSeq = startedSeq;
            settle({
              ...state,
              status: "error",
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
    };

    return {
      get: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      refresh: load,
      start: () => {
        if (signature === null) return undefined;
        const release = source.subscribe({
          fact(fact) {
            if (inflight) arrived.push(fact);
            else if (isStale(state, fact)) load();
          },
          gap() {
            if (inflight) missed = true;
            else load();
          },
        });
        load();
        return () => {
          release();
          inflight?.abort();
          inflight = null;
        };
      },
    };
  }, [signature, source]);

  useEffect(() => store.start(), [store]);
  const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
  return { ...snapshot, refresh: store.refresh };
}

/**
 * What a displayed read tells its `<WorkRoute>`: what it ran on (the only source of the native
 * observation fence), whether it is being replaced, and the Works it took (its `work:` deps).
 */
export function useDisplayedRead(read: Pick<ReadResult<unknown>, "ranOn" | "status" | "deps">) {
  const works = useMemo(() => readWorks(read.deps), [read.deps]);
  return { ranOn: read.ranOn, stale: read.status !== "ready", works };
}

/** Adapt a `ReadResult<T>` into the `ReadingState<T>` shape expected by product pane components. */
export function toReadingState<T>(result: ReadResult<T>): ReadingState<T> {
  const data = result.data as Immutable<T> | undefined;
  if (result.error) {
    return data !== undefined
      ? { state: "stale", value: data, reason: result.error }
      : { state: "refused", reason: result.error };
  }
  if (result.status === "loading") {
    return data !== undefined ? { state: "refreshing", value: data } : { state: "reading" };
  }
  if (result.status === "idle" || data === undefined) {
    return { state: "not-yet-run" };
  }
  return { state: "ready", value: data };
}
