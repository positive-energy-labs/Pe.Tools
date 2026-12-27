import { useEffect, useMemo, useSyncExternalStore } from "react";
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
import { createLiveRead, mountable, staleBySeq } from "./live-read";

export interface ReadResult<T> {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: T | undefined;
  readonly reading: ReadingState<T>;
  readonly seq: number | undefined;
  readonly deps: readonly FeedDep[];
  readonly ranOn: RanOn | undefined;
  readonly evaluation: string | undefined;
  readonly error: string | null;
  readonly refresh: (written?: (data: T) => T) => void;
}

export type ReadDescriptor<T> =
  | HostRead
  | { readonly key: string; readonly data: z.ZodType<T> }
  | string;

export interface ReadOptions<T = unknown> {
  readonly target?: ExecutionTarget | null;
  readonly schema?: z.ZodType<T>;
  readonly feed?: FeedClient;
  readonly client?: Pick<typeof peClient, "response">;
}

type ReadState<T> = Omit<ReadResult<T>, "reading" | "refresh"> & {
  readonly failedAtSeq: number | null;
};

const EMPTY_DEPS: readonly FeedDep[] = [];
const IDLE_STATE: ReadState<never> = {
  status: "idle",
  data: undefined,
  seq: undefined,
  deps: EMPTY_DEPS,
  ranOn: undefined,
  evaluation: undefined,
  error: null,
  failedAtSeq: null,
};

const refreshDetailsSchema = z.object({
  seq: z.number().int().nonnegative(),
  deps: z.array(feedDepSchema),
});

class RefreshRefusal extends Error {
  readonly seq: number;
  readonly deps: readonly FeedDep[];
  constructor(message: string, seq: number, deps: readonly FeedDep[]) {
    super(message);
    this.seq = seq;
    this.deps = deps;
  }
}

const isHostRead = (read: ReadDescriptor<unknown>): read is HostRead =>
  typeof read === "object" && "request" in read;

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
  let answer: {
    readonly value?: unknown;
    readonly seq: number;
    readonly deps: readonly FeedDep[];
    readonly ranOn: RanOn;
    readonly evaluation: string;
  };
  if (isHostRead(read)) {
    const parsedArgs = z.record(z.string(), z.unknown()).parse(read.input.parse(args));
    const picked: ExecutionTarget = options.target ?? { kind: "host" };
    const built = builtRequestSchema.parse(read.request(parsedArgs, picked));
    const body = {
      read: built.read ?? read.key,
      args: { ...parsedArgs, target: normalizeTarget(picked), ...built.args },
    };
    answer = read.output.parse(await postReadsValue(options.client, read.key, body, signal));
  } else {
    const key = readKeyOf(read);
    const body = {
      read: key,
      args: options.target ? { ...args, target: normalizeTarget(options.target) } : args,
    };
    const decoder =
      typeof read === "object"
        ? statelessReadResponse(read.data)
        : statelessReadResponse(options.schema ?? z.unknown());
    answer = decoder.parse(await postReadsValue(options.client, key, body, signal));
  }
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

function readingStateOf<T>({
  status,
  data,
  error,
}: Omit<ReadState<T>, "failedAtSeq">): ReadingState<T> {
  const value = data as Immutable<T> | undefined;
  if (error)
    return value !== undefined
      ? { state: "stale", value, reason: error }
      : { state: "refused", reason: error };
  if (status === "loading")
    return value !== undefined ? { state: "refreshing", value } : { state: "reading" };
  return status === "idle" || value === undefined
    ? { state: "not-yet-run" }
    : { state: "ready", value };
}

const idleStore = {
  get: () => IDLE_STATE,
  subscribe: () => () => {},
  mount: () => undefined,
  refresh: () => {},
};

export function useRead<T>(
  read: ReadDescriptor<T>,
  args: Readonly<Record<string, unknown>> | null,
  options: ReadOptions<T> = {},
): ReadResult<T> {
  const source = options.feed ?? feed;
  const client = options.client ?? peClient;
  const target = normalizeTarget(options.target);
  const schema = options.schema;
  const key = readKeyOf(read);
  const decoder = typeof read === "object" ? (isHostRead(read) ? read : read.data) : schema;
  const signature = useMemo(
    () => (args === null ? null : canonicalRouteInput({ read: key, args, target })),
    [key, args, target],
  );

  const store = useMemo(() => {
    if (signature === null || args === null) return idleStore;
    const captured = { read, args: { ...args }, target, schema, client };
    const initial: ReadState<T> = { ...IDLE_STATE, status: "loading" };
    const mounted = mountable(initial, () =>
      createLiveRead<ReadState<T>>({
        initial,
        source,
        isStale: staleBySeq,
        project: (state, loading) =>
          loading && (state.status !== "loading" || state.error !== null)
            ? { ...state, status: "loading", error: null }
            : state,
        async fetch(signal, startedSeq, current) {
          try {
            const answer = await fetchStateless<T>(captured.read, captured.args, captured, signal);
            return { status: "ready", ...answer, error: null, failedAtSeq: null };
          } catch (error: unknown) {
            if (signal.aborted) throw error;
            if (error instanceof RefreshRefusal)
              return {
                ...current,
                status: "error",
                seq: error.seq,
                deps: error.deps,
                error: error.message,
                failedAtSeq: null,
              };
            return {
              ...current,
              status: "error",
              error: error instanceof Error ? error.message : String(error),
              failedAtSeq: current.seq === undefined ? startedSeq : null,
            };
          }
        },
      }),
    );
    const refresh: ReadResult<T>["refresh"] = (written) =>
      mounted
        .current()
        ?.refresh((held) => (written && held.data ? { ...held, data: written(held.data) } : held));
    return { ...mounted, refresh };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, source, client, decoder]);

  useEffect(() => store.mount(), [store]);
  const { failedAtSeq: _failedAtSeq, ...snapshot } = useSyncExternalStore(
    store.subscribe,
    store.get,
    store.get,
  ) as ReadState<T>;
  const reading = useMemo(() => readingStateOf(snapshot), [snapshot]);
  return { ...snapshot, reading, refresh: store.refresh };
}

export function useDisplayedRead(read: Pick<ReadResult<unknown>, "ranOn" | "status" | "deps">) {
  const works = useMemo(() => readWorks(read.deps), [read.deps]);
  return { ranOn: read.ranOn, stale: read.status !== "ready", works };
}
