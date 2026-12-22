/**
 * Environment and shell resource readings over `POST /pe/reads/value` (`host.resource`) + `#/work/feed`.
 * All canonical `deps` and `seq` come strictly from the host's `StatelessRead` answer — zero
 * browser-side dep tables. Chrome reads the same mounted seed as its route when `?fixture=` is active.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  readingKey,
  shellTransferSchema,
  statelessReadAnswer,
  type DocumentKey,
  type FeedDep,
  type Reading,
  type ReadingRequest,
  type ShellCut,
} from "@pe/host-contracts/agent";
import {
  bridgeSessionsListSchema,
  type BridgeSessionListEntry,
  type HostOpResponse,
} from "@pe/host-contracts/operation-types";
import { currentFixture, fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { deepEqual, useRouter } from "@tanstack/react-router";
import { Exit, Schema } from "effect";
import { explicitPeClient, peClient } from "./pe-client";
import { feed, type FeedClient } from "#/work/feed";
import { createLiveRead, staleBySeq } from "#/work/live-read";

const absent: Reading<never> = { state: "absent" };

export const previousOf = <T>(reading: Reading<T>): T | undefined =>
  reading.state === "ready"
    ? reading.observation
    : reading.state === "absent"
      ? undefined
      : reading.previous;

function decodeResource(request: ReadingRequest, value: unknown): Reading<unknown> {
  if (request.kind === "inventory") {
    const decoded = Schema.decodeUnknownExit(bridgeSessionsListSchema)(value);
    return Exit.isFailure(decoded)
      ? { state: "failed", message: "Host inventory does not decode." }
      : { state: "ready", observation: decoded.value };
  }
  if (request.kind === "shell") {
    const parsed = shellTransferSchema.safeParse(value);
    if (!parsed.success) return { state: "failed", message: "Shell reading does not decode." };
    const cut = {
      ...Object.fromEntries(parsed.data.frames.map((frame) => [frame.domain, frame])),
      seq: parsed.data.sequence,
    } as ShellCut;
    return { state: "ready", observation: cut };
  }
  return { state: "ready", observation: value };
}

type ResourceSnapshot = {
  readonly reading: Reading<unknown>;
  readonly seq: number | undefined;
  readonly deps: readonly FeedDep[];
  readonly failedAtSeq: number | null;
};

const EVICT_GRACE_MS = 500;
const SHELL_REQUEST: ReadingRequest = { kind: "shell" };

// The window's Places, connections and discovery lists stay current at a checkpoint.
// Document-scoped catalogues, field options and Work still carry the viewed point.
const currentShell = (request: ReadingRequest) =>
  request.kind === "shell" ||
  request.kind === "inventory" ||
  request.kind === "machine" ||
  request.kind === "thread-work" ||
  (request.kind === "sdk" && request.read === "recents") ||
  (request.kind === "capabilities" && !request.doc && !request.session);

const failedReading = (current: Reading<unknown>, message: string): Reading<unknown> => {
  const prev = previousOf(current);
  return { state: "failed", message, ...(prev === undefined ? {} : { previous: prev }) };
};
const loadingReading = (key: string, previous?: unknown): Reading<unknown> => ({
  state: "loading",
  requestId: key,
  deadline: Date.now() + 30_000,
  ...(previous === undefined ? {} : { previous }),
});

const failSnapshot = (
  current: ResourceSnapshot,
  startedSeq: number,
  message: string,
): ResourceSnapshot => ({
  ...current,
  reading: failedReading(current.reading, message),
  failedAtSeq: current.seq === undefined ? startedSeq : null,
});

export function createResourceStore(
  ports: { readonly source?: FeedClient; readonly client?: Pick<typeof peClient, "response"> } = {},
) {
  const source = ports.source ?? feed;
  const makeEntry = (key: string, request: ReadingRequest) => ({
    key,
    refs: 0,
    stop: undefined as (() => void) | undefined,
    evictTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    engine: createLiveRead<ResourceSnapshot>({
      initial: { reading: loadingReading(key), seq: undefined, deps: [], failedAtSeq: null },
      source,
      isStale: staleBySeq,
      project: (s, loading) =>
        loading && s.reading.state !== "loading"
          ? { ...s, reading: loadingReading(key, previousOf(s.reading)) }
          : s,
      async fetch(signal, startedSeq, current) {
        try {
          const client = ports.client ?? (currentShell(request) ? explicitPeClient : peClient);
          const response = await client.response(
            "reads.value",
            { body: { read: "host.resource", args: request } },
            { signal },
          );
          if (!response.ok) {
            const raw = (await response.json().catch(() => null)) as {
              message?: unknown;
              error?: unknown;
            } | null;
            const detail =
              typeof raw?.message === "string"
                ? raw.message
                : typeof raw?.error === "string"
                  ? raw.error
                  : `Resource read refused (${response.status})`;
            return failSnapshot(current, startedSeq, detail);
          }
          const parsed = statelessReadAnswer.parse(await response.json());
          return {
            reading: decodeResource(request, parsed.value),
            seq: parsed.seq,
            deps: parsed.deps,
            failedAtSeq: null,
          };
        } catch (error: unknown) {
          if (signal.aborted) throw error;
          return failSnapshot(
            current,
            startedSeq,
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    }),
  });
  const entries = new Map<string, ReturnType<typeof makeEntry>>();
  const getEntry = (request: ReadingRequest) => {
    const key = readingKey(request);
    let entry = entries.get(key);
    if (!entry) entries.set(key, (entry = makeEntry(key, request)));
    return entry;
  };

  function acquire(request: ReadingRequest, listener: () => void): () => void {
    const entry = getEntry(request);
    clearTimeout(entry.evictTimer);
    entry.evictTimer = undefined;
    entry.refs += 1;
    const unsubscribe = entry.engine.subscribe(listener);
    entry.stop ??= entry.engine.start();
    return () => {
      unsubscribe();
      entry.refs = Math.max(0, entry.refs - 1);
      if (entry.refs > 0) return;
      clearTimeout(entry.evictTimer);
      entry.evictTimer = setTimeout(() => {
        entry.evictTimer = undefined;
        if (entry.refs > 0) return;
        entry.stop?.();
        entry.stop = undefined;
        entries.delete(entry.key);
      }, EVICT_GRACE_MS);
    };
  }

  return {
    getEntry,
    acquire,
    refresh(request: ReadingRequest) {
      entries.get(readingKey(request))?.engine.refresh();
      if (request.kind === "machine" || request.kind === "inventory")
        entries.get(readingKey(SHELL_REQUEST))?.engine.refresh();
    },
    readShellCut(): ShellCut | null {
      const entry = entries.get(readingKey(SHELL_REQUEST));
      return entry ? (previousOf(entry.engine.get().reading as Reading<ShellCut>) ?? null) : null;
    },
    subscribeShellCut(listener: (cut: ShellCut | null, fresh: boolean) => void) {
      return acquire(SHELL_REQUEST, () => {
        const reading = getEntry(SHELL_REQUEST).engine.get().reading as Reading<ShellCut>;
        listener(previousOf(reading) ?? null, reading.state === "ready");
      });
    },
  };
}

const resources = createResourceStore();

/** Force an active resource reading (`machine`, `shell`, etc.) to re-read immediately. */
export const { refresh: refreshResource, readShellCut, subscribeShellCut } = resources;

export function useResourceReading<T = unknown>(request: ReadingRequest | null): Reading<T> {
  const key = request ? readingKey(request) : null;
  const reqRef = useRef(request);
  reqRef.current = request;
  const subscribe = useCallback(
    (l: () => void) => (key && reqRef.current ? resources.acquire(reqRef.current, l) : () => {}),
    [key],
  );
  const getSnapshot = useCallback(
    () =>
      (key && reqRef.current
        ? resources.getEntry(reqRef.current).engine.get().reading
        : absent) as Reading<T>,
    [key],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useEnvironmentAccess() {
  const router = useRouter({ warn: false });
  const subscribe = useCallback(
    (notify: () => void) => (router ? router.subscribe("onResolved", notify) : () => {}),
    [router],
  );
  const snapshot = () => {
    const search = router?.state.location.search;
    return search == null ? currentFixture() : fixtureName(search);
  };
  const name = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { key: name, remote: name === null };
}

export const useEnvironmentReading = <T>(
  request: ReadingRequest | null,
  slot: string = request?.kind ?? "",
) => useEnvironmentReadingSlice<T, Reading<T>>(request, (reading) => reading, slot);

export function useEnvironmentReadingSlice<T, S>(
  request: ReadingRequest | null,
  select: (reading: Reading<T>) => S,
  slot: string = request?.kind ?? "",
) {
  const access = useEnvironmentAccess();
  const liveRaw = useResourceReading<T>(access.remote ? request : null);
  const held = useRef<S | undefined>(undefined);
  const nextLive = select(liveRaw);
  const live =
    held.current !== undefined && deepEqual(held.current, nextLive)
      ? held.current
      : (held.current = nextLive);
  const name = access.key;
  const identity = useMemo(() => ({ name, slot }), [name, slot]);
  const [saved, setSaved] = useState<{ key: typeof identity; reading: Reading<T> } | null>(null);
  useEffect(() => {
    if (name === null) return;
    let active = true;
    void import("./environment-examples.fixture")
      .then(({ environmentExample }) => {
        if (active)
          setSaved({ key: identity, reading: environmentExample(name, slot) as Reading<T> });
      })
      .catch((error: unknown) => {
        if (active)
          setSaved({ key: identity, reading: { state: "failed", message: String(error) } });
      });
    return () => {
      active = false;
    };
  }, [identity, name, slot]);
  return {
    ...access,
    reading: access.remote
      ? live
      : select(saved?.key === identity ? saved.reading : { state: "absent" }),
  };
}

export const useInventory = (enabled = true) =>
  useResourceReading<{ sessions: BridgeSessionListEntry[] }>(
    enabled ? { kind: "inventory" } : null,
  );

export type FieldOptionsData = HostOpResponse<"revit.catalog.field-options">;

export const useFieldOptionsReading = (
  target: DocumentKey | null | undefined,
  key: string | undefined,
  context: Record<string, string> = {},
): Reading<FieldOptionsData> =>
  useResourceReading<FieldOptionsData>(
    target && key ? { kind: "field-options", target, key, context } : null,
  );
