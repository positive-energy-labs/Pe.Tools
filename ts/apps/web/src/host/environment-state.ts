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
  type Reading,
  type ReadingRequest,
  type ShellCut,
} from "@pe/host-contracts/agent";
import {
  bridgeSessionsListSchema,
  type BridgeSessionListEntry,
  type HostOpResponse,
} from "@pe/host-contracts/operation-types";
import { useRouteSearchSlice } from "@pe/web-kernel/shell/activity";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { deepEqual } from "@tanstack/react-router";
import { Exit, Schema } from "effect";
import { peClient } from "./pe-client";
import { feed, type FeedClient } from "#/work/feed";
import { createLiveRead, type LiveReadEngine } from "#/work/live-read";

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

interface ResourceEntry {
  readonly key: string;
  readonly engine: LiveReadEngine<Reading<unknown>>;
  refs: number;
  stop?: () => void;
  evictTimer?: ReturnType<typeof setTimeout>;
}

const EVICT_GRACE_MS = 500;
const SHELL_REQUEST: ReadingRequest = { kind: "shell" };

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

export function createResourceStore(
  ports: {
    readonly source?: FeedClient;
    readonly client?: Pick<typeof peClient, "response">;
  } = {},
) {
  const source = ports.source ?? feed;
  const client = ports.client ?? peClient;
  const entries = new Map<string, ResourceEntry>();

  function getEntry(request: ReadingRequest): ResourceEntry {
    const key = readingKey(request);
    const existing = entries.get(key);
    if (existing) return existing;
    const engine = createLiveRead<Reading<unknown>>({
      initial: loadingReading(key),
      source,
      onReloading: (next) => loadingReading(key, previousOf(next)),
      async load(signal, current) {
        try {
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
            return { state: failedReading(current, detail), failed: true };
          }
          const parsed = statelessReadAnswer.parse(await response.json());
          return {
            state: decodeResource(request, parsed.value),
            seq: parsed.seq,
            deps: parsed.deps,
          };
        } catch (error: unknown) {
          return {
            state: failedReading(current, error instanceof Error ? error.message : String(error)),
            failed: true,
          };
        }
      },
    });
    const entry: ResourceEntry = { key, engine, refs: 0 };
    entries.set(key, entry);
    return entry;
  }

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
      entries.get(readingKey(request))?.engine.reload();
      if (request.kind === "machine" || request.kind === "inventory")
        entries.get(readingKey(SHELL_REQUEST))?.engine.reload();
    },
    readShellCut(): ShellCut | null {
      const entry = entries.get(readingKey(SHELL_REQUEST));
      return entry ? (previousOf(entry.engine.get() as Reading<ShellCut>) ?? null) : null;
    },
    subscribeShellCut(listener: (cut: ShellCut | null, fresh: boolean) => void) {
      return acquire(SHELL_REQUEST, () => {
        const reading = getEntry(SHELL_REQUEST).engine.get() as Reading<ShellCut>;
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
    (listener: () => void) =>
      key && reqRef.current ? resources.acquire(reqRef.current, listener) : () => {},
    [key],
  );
  const getSnapshot = useCallback(
    (): Reading<T> =>
      key && reqRef.current
        ? (resources.getEntry(reqRef.current).engine.get() as Reading<T>)
        : absent,
    [key],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useResourceReadingSlice<T, S>(
  request: ReadingRequest | null,
  select: (reading: Reading<T>) => S,
): S {
  const reading = useResourceReading<T>(request);
  const held = useRef<S | undefined>(undefined);
  const next = select(reading);
  if (held.current !== undefined && deepEqual(held.current, next)) return held.current;
  held.current = next;
  return next;
}

export function useEnvironmentAccess() {
  const name = useRouteSearchSlice(fixtureName);
  return { key: name, remote: name === null };
}

export function useEnvironmentReading<T>(
  request: ReadingRequest | null,
  slot: string = request?.kind ?? "",
) {
  return useEnvironmentReadingSlice<T, Reading<T>>(request, (reading) => reading, slot);
}

export function useEnvironmentReadingSlice<T, S>(
  request: ReadingRequest | null,
  select: (reading: Reading<T>) => S,
  slot: string = request?.kind ?? "",
) {
  const access = useEnvironmentAccess();
  const live = useResourceReadingSlice<T, S>(access.remote ? request : null, select);
  const name = access.key;
  const identity = useMemo(() => ({ name, slot }), [name, slot]);
  const [saved, setSaved] = useState<{ key: typeof identity; reading: Reading<T> } | null>(null);
  useEffect(() => {
    if (name === null) return;
    let active = true;
    void (async () => {
      const { environmentExample } = await import("./environment-examples.fixture");
      const reading = environmentExample(name, slot);
      if (active) setSaved({ key: identity, reading: reading as Reading<T> });
    })().catch((error: unknown) => {
      if (active) setSaved({ key: identity, reading: { state: "failed", message: String(error) } });
    });
    return () => {
      active = false;
    };
  }, [identity, name, slot]);
  return {
    ...access,
    reading: access.remote
      ? live
      : saved?.key === identity
        ? select(saved.reading)
        : select({ state: "absent" }),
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
