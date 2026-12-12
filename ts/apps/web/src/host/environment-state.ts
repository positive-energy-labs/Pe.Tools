/**
 * Environment and shell resource readings over `POST /pe/reads/value` (`host.resource`) + `#/work/feed`.
 * All canonical `deps` and `seq` come strictly from the host's `StatelessRead` answer — zero
 * browser-side dep tables. Chrome reads the same mounted seed as its route when `?fixture=` is active.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  readingKey,
  shellTransferSchema,
  staleUnder,
  statelessReadAnswer,
  type DocumentKey,
  type FeedDep,
  type FeedFact,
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
import { feed } from "#/work/feed";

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
  deps: readonly FeedDep[];
  reading: Reading<unknown>;
  seq: number | undefined;
  failedAtSeq: number | null;
  refs: number;
  readonly listeners: Set<() => void>;
  inflight: AbortController | null;
  arrived: FeedFact[];
  missed: boolean;
  stop?: () => void;
  evictTimer?: ReturnType<typeof setTimeout>;
  reload(): void;
}

const EVICT_GRACE_MS = 500;
const entries = new Map<string, ResourceEntry>();

const isEntryStale = (entry: ResourceEntry, fact: FeedFact): boolean =>
  entry.seq !== undefined
    ? staleUnder({ seq: entry.seq, deps: entry.deps }, fact)
    : entry.failedAtSeq !== null && fact.seq > entry.failedAtSeq;

interface ResourceFetchResult {
  readonly reading: Reading<unknown>;
  readonly seq?: number;
  readonly deps?: readonly FeedDep[];
}

function getEntry(request: ReadingRequest): ResourceEntry {
  const key = readingKey(request);
  const existing = entries.get(key);
  if (existing) return existing;
  const entry: ResourceEntry = {
    key,
    deps: [],
    reading: { state: "loading", requestId: key, deadline: Date.now() + 30_000 },
    seq: undefined,
    failedAtSeq: null,
    refs: 0,
    listeners: new Set(),
    inflight: null,
    arrived: [],
    missed: false,
    reload() {
      entry.inflight?.abort();
      const controller = (entry.inflight = new AbortController());
      let startedSeq = 0;
      void feed
        .ready()
        .then(async (): Promise<ResourceFetchResult> => {
          startedSeq = feed.seq ?? 0;
          const response = await peClient.response(
            "reads.value",
            { body: { read: "host.resource", args: request } },
            { signal: controller.signal },
          );
          if (!response.ok) {
            const raw = (await response.json().catch(() => null)) as {
              message?: unknown;
              error?: unknown;
            } | null;
            const prev = previousOf(entry.reading);
            const detail =
              typeof raw?.message === "string"
                ? raw.message
                : typeof raw?.error === "string"
                  ? raw.error
                  : `Resource read refused (${response.status})`;
            return {
              reading: {
                state: "failed",
                message: detail,
                ...(prev === undefined ? {} : { previous: prev }),
              },
            };
          }
          const parsed = statelessReadAnswer.parse(await response.json());
          return {
            reading: decodeResource(request, parsed.value),
            seq: parsed.seq,
            deps: parsed.deps,
          };
        })
        .catch((error: unknown): ResourceFetchResult => {
          const prev = previousOf(entry.reading);
          return {
            reading: {
              state: "failed",
              message: error instanceof Error ? error.message : String(error),
              ...(prev === undefined ? {} : { previous: prev }),
            },
          };
        })
        .then((next) => {
          if (controller.signal.aborted) return;
          entry.inflight = null;
          if (next.seq !== undefined && next.deps !== undefined) {
            entry.seq = next.seq;
            entry.deps = next.deps;
            entry.failedAtSeq = null;
          } else if (entry.seq === undefined) {
            entry.failedAtSeq = startedSeq;
          }
          const again = entry.missed || entry.arrived.some((fact) => isEntryStale(entry, fact));
          entry.arrived = [];
          entry.missed = false;
          entry.reading = next.reading;
          for (const listener of entry.listeners) listener();
          if (again) entry.reload();
        });
    },
  };
  entries.set(key, entry);
  return entry;
}

function acquire(request: ReadingRequest, listener: () => void): () => void {
  const entry = getEntry(request);
  if (entry.evictTimer !== undefined) {
    clearTimeout(entry.evictTimer);
    entry.evictTimer = undefined;
  }
  const wasInactive = entry.stop === undefined;
  entry.refs += 1;
  entry.listeners.add(listener);
  if (wasInactive) {
    entry.stop = feed.subscribe({
      fact(fact) {
        if (entry.inflight) entry.arrived.push(fact);
        else if (isEntryStale(entry, fact)) entry.reload();
      },
      gap() {
        if (entry.inflight) entry.missed = true;
        else entry.reload();
      },
    });
    entry.reload();
  }
  return () => {
    entry.listeners.delete(listener);
    entry.refs -= 1;
    if (entry.refs <= 0) {
      entry.refs = 0;
      if (entry.evictTimer !== undefined) clearTimeout(entry.evictTimer);
      entry.evictTimer = setTimeout(() => {
        entry.evictTimer = undefined;
        if (entry.refs > 0) return;
        entry.stop?.();
        entry.stop = undefined;
        entry.inflight?.abort();
        entry.inflight = null;
        entries.delete(entry.key);
      }, EVICT_GRACE_MS);
    }
  };
}

/** Force an active resource reading (`machine`, `shell`, etc.) to re-read immediately. */
export function refreshResource(request: ReadingRequest): void {
  entries.get(readingKey(request))?.reload();
  if (request.kind === "machine" || request.kind === "inventory") {
    entries.get(readingKey({ kind: "shell" }))?.reload();
  }
}

export function useResourceReading<T = unknown>(request: ReadingRequest | null): Reading<T> {
  const key = request ? readingKey(request) : null;
  const reqRef = useRef(request);
  reqRef.current = request;
  const subscribe = useCallback(
    (listener: () => void) =>
      key && reqRef.current ? acquire(reqRef.current, listener) : () => {},
    [key],
  );
  const getSnapshot = useCallback(
    (): Reading<T> =>
      key && reqRef.current ? (getEntry(reqRef.current).reading as Reading<T>) : absent,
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

const SHELL_REQUEST: ReadingRequest = { kind: "shell" };

export function readShellCut(): ShellCut | null {
  const entry = entries.get(readingKey(SHELL_REQUEST));
  return entry ? (previousOf(entry.reading as Reading<ShellCut>) ?? null) : null;
}

export function subscribeShellCut(listener: (cut: ShellCut | null, fresh: boolean) => void) {
  return acquire(SHELL_REQUEST, () => {
    const reading = getEntry(SHELL_REQUEST).reading as Reading<ShellCut>;
    listener(previousOf(reading) ?? null, reading.state === "ready");
  });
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
