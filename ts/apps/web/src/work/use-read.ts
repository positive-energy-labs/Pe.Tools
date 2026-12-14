import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  canonicalRouteInput,
  feedDepSchema,
  statelessReadResponse,
  readWorks,
  type ExecutionTarget,
  type FeedDep,
  type Immutable,
  type RanOn,
  type ReadingState,
} from "@pe/host-contracts/agent";
import type { HostRead } from "@pe/host-contracts/agent/route";
import { peClient } from "#/host/pe-client";
import { readableRefusal } from "#/route/readable-refusal";
import { feed, type FeedClient } from "./feed";
import { createLiveRead } from "./live-read";

export interface ReadResult<T> {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: T | undefined;
  readonly reading: ReadingState<T>;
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

function readingStateOf<T>(state: ReadState<T>): ReadingState<T> {
  const value = state.data as Immutable<T> | undefined;
  if (state.error)
    return value !== undefined
      ? { state: "stale", value, reason: state.error }
      : { state: "refused", reason: state.error };
  if (state.status === "loading")
    return value !== undefined ? { state: "refreshing", value } : { state: "reading" };
  return state.status === "idle" || value === undefined
    ? { state: "not-yet-run" }
    : { state: "ready", value };
}

const idleStore = {
  get: () => IDLE_STATE,
  subscribe: () => () => {},
  start: () => undefined,
  reload: () => {},
};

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

  const store = useMemo(
    () =>
      signature === null
        ? idleStore
        : createLiveRead<ReadState<T>>({
            initial: { ...IDLE_STATE, status: "loading" },
            source,
            waitForReady: () => {
              const current = latest.current;
              return !(
                current.fixture !== null &&
                isHostRead(current.read) &&
                Boolean(current.read.source.provide)
              );
            },
            onStart: (state) =>
              state.status === "loading" ? undefined : { ...state, status: "loading", error: null },
            onReloading: (state) => ({ ...state, status: "loading" }),
            async load(signal, state) {
              const current = latest.current;
              try {
                const answer = await fetchStateless<T>(
                  current.read,
                  { ...(current.args ?? {}) },
                  {
                    target: current.target,
                    fixture: current.fixture,
                    schema: current.schema,
                    client: current.client,
                  },
                  signal,
                );
                return {
                  state: {
                    status: "ready",
                    data: answer.data,
                    seq: answer.seq,
                    deps: answer.deps,
                    ranOn: answer.ranOn,
                    evaluation: answer.evaluation,
                    error: null,
                  },
                  seq: answer.seq,
                  deps: answer.deps,
                };
              } catch (error: unknown) {
                if (error instanceof RefreshRefusal) {
                  return {
                    state: {
                      ...state,
                      status: "error",
                      seq: error.seq,
                      deps: error.deps,
                      error: error.message,
                    },
                    seq: error.seq,
                    deps: error.deps,
                  };
                }
                return {
                  state: {
                    ...state,
                    status: "error",
                    error: error instanceof Error ? error.message : String(error),
                  },
                  failed: true,
                };
              }
            },
          }),
    [signature, source],
  );

  useEffect(() => store.start(), [store]);
  const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get) as ReadState<T>;
  const reading = useMemo(() => readingStateOf(snapshot), [snapshot]);
  return { ...snapshot, reading, refresh: store.reload };
}

/**
 * What a displayed read tells its `<WorkRoute>`: what it ran on (the only source of the native
 * observation fence), whether it is being replaced, and the Works it took (its `work:` deps).
 */
export function useDisplayedRead(read: Pick<ReadResult<unknown>, "ranOn" | "status" | "deps">) {
  const works = useMemo(() => readWorks(read.deps), [read.deps]);
  return { ranOn: read.ranOn, stale: read.status !== "ready", works };
}
