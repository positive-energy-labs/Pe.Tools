/**
 * Host readings over the single `/feed` SSE stream + `POST /pe/reading` (ADR 0067, Contract 3).
 * Replaces the retired Route-Kernel `resource-stream.ts` + `resource-state.ts` replication OS.
 */
import {
  addressSchema,
  documentKeySchema,
  readingKey,
  shellTransferSchema,
  type DocumentKey,
  type FeedFact,
  type Reading,
  type ReadingRequest,
  type ShellCut,
  type TargetInventory,
} from "@pe/agent-contracts";
import type { Custody, Lane } from "@pe/host-contracts/contracts";
import {
  bridgeSessionsListSchema,
  type BridgeSessionListEntry,
  type HostOpResponse,
} from "@pe/host-contracts/operation-types";
import { deepEqual } from "@tanstack/react-router";
import { Exit, Schema } from "effect";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { peClient } from "#/host/pe-client";
import { feed } from "./feed-client";
import { feedSnapshot, type Snapshot } from "./feed-snapshot";

const absent: Reading<never> = { state: "absent" };

export const previousOf = <T>(reading: Reading<T>): T | undefined =>
  reading.state === "ready"
    ? reading.observation
    : reading.state === "absent"
      ? undefined
      : reading.previous;

/** Re-types one Reading's observation without changing its lifecycle or its retained evidence. */
export const mapReading = <A, B>(reading: Reading<A>, project: (value: A) => B): Reading<B> =>
  reading.state === "ready"
    ? { ...reading, observation: project(reading.observation) }
    : reading.state === "stale"
      ? { ...reading, previous: project(reading.previous) }
      : reading.state === "absent"
        ? reading
        : { ...reading, previous: reading.previous ? project(reading.previous) : undefined };

function isStale(request: ReadingRequest, key: string, fact: FeedFact): boolean {
  const { event } = fact;
  if (event.kind === "reading") {
    if (event.key === key) return true;
    if (request.kind === "agent-session" && event.key === "agent-sessions") return true;
    if (
      (request.kind === "capabilities" ||
        request.kind === "field-options" ||
        request.kind === "thread-work") &&
      event.key === "inventory"
    )
      return true;
    return false;
  }
  if (event.kind === "work") {
    return request.kind === "shell" || request.kind === "thread-work";
  }
  if (event.kind === "command") {
    return (
      request.kind === "shell" ||
      request.kind === "receipts" ||
      request.kind === "thread-work" ||
      request.kind === "agent-session"
    );
  }
  return false;
}

interface ReadingEntry {
  readonly request: ReadingRequest;
  readonly key: string;
  readonly snapshot: ReturnType<typeof feedSnapshot<Reading<unknown>>>;
  refs: number;
  stop?: () => void;
}

const entries = new Map<string, ReadingEntry>();

function decodeReadingValue(request: ReadingRequest, value: unknown): Reading<unknown> {
  if (request.kind === "inventory") {
    const decoded = Schema.decodeUnknownExit(bridgeSessionsListSchema)(value);
    if (Exit.isFailure(decoded)) {
      return { state: "failed", message: "Host inventory does not decode." };
    }
    return { state: "ready", observation: decoded.value };
  }
  if (request.kind === "shell") {
    const parsed = shellTransferSchema.safeParse(value);
    if (!parsed.success) {
      return { state: "failed", message: "Shell reading does not decode." };
    }
    const cut = Object.fromEntries(
      parsed.data.frames.map((frame) => [frame.domain, frame]),
    ) as ShellCut;
    return { state: "ready", observation: cut };
  }
  return { state: "ready", observation: value };
}

function getEntry(request: ReadingRequest): ReadingEntry {
  const key = readingKey(request);
  const existing = entries.get(key);
  if (existing) return existing;
  const snapshot = feedSnapshot<Reading<unknown>>({
    feed,
    load: async (signal): Promise<Reading<unknown>> => {
      const answer = await peClient.call("reading.get", { body: request }, { signal });
      if (!answer.ok) {
        return { state: "failed", message: String(answer.error) };
      }
      const next = decodeReadingValue(request, answer.value);
      return next.state === "ready" && typeof answer.changed === "boolean"
        ? { ...next, changed: answer.changed }
        : next;
    },
    stale: (fact) => isStale(request, key, fact),
  });
  const entry: ReadingEntry = { request, key, snapshot, refs: 0 };
  entries.set(key, entry);
  return entry;
}

function projectSnapshot<T>(snap: Snapshot<Reading<unknown>>, requestKey: string): Reading<T> {
  const held = snap.value as Reading<T> | undefined;
  if (snap.error) {
    const prev = held ? previousOf(held) : undefined;
    return {
      state: "failed",
      message: snap.error,
      ...(prev === undefined ? {} : { previous: prev }),
    };
  }
  if (held) return held;
  if (snap.loading) {
    return { state: "loading", requestId: requestKey, deadline: Date.now() + 30_000 };
  }
  return absent;
}

function acquireEntry(request: ReadingRequest, listener: () => void): () => void {
  const entry = getEntry(request);
  entry.refs += 1;
  if (entry.refs === 1) entry.stop = entry.snapshot.start();
  const unsub = entry.snapshot.subscribe(listener);
  return () => {
    unsub();
    entry.refs -= 1;
    if (entry.refs <= 0) {
      entry.stop?.();
      entry.stop = undefined;
      entries.delete(entry.key);
    }
  };
}

/** Force a reading to refresh from the host immediately. */
export function dirty(request: ReadingRequest, _scope?: string): void {
  const entry = entries.get(readingKey(request));
  entry?.snapshot.reload();
  if (request.kind === "machine" || request.kind === "inventory") {
    entries.get(readingKey({ kind: "shell" }))?.snapshot.reload();
  }
}

/** Subscribe imperatively to a reading (returns unsubscribe). */
export function subscribeReading<T = unknown>(
  request: ReadingRequest,
  onChange: (reading: Reading<T>) => void,
): () => void {
  const entry = getEntry(request);
  const emit = () => onChange(projectSnapshot<T>(entry.snapshot.get(), entry.key));
  const release = acquireEntry(request, emit);
  emit();
  return release;
}

/** Subscribe to a host reading over `/feed` + `POST /pe/reading`. */
export function useReading<T = unknown>(request: ReadingRequest | null): Reading<T> {
  const key = request ? readingKey(request) : null;
  const reqRef = useRef(request);
  reqRef.current = request;
  const cacheRef = useRef<{ snap: Snapshot<Reading<unknown>> | undefined; value: Reading<T> }>({
    snap: undefined,
    value: absent,
  });
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key || !reqRef.current) return () => {};
      return acquireEntry(reqRef.current, listener);
    },
    [key],
  );
  const getSnapshot = useCallback((): Reading<T> => {
    if (!key || !reqRef.current) return absent;
    const snap = getEntry(reqRef.current).snapshot.get();
    if (cacheRef.current.snap === snap) return cacheRef.current.value;
    const next = projectSnapshot<T>(snap, key);
    cacheRef.current = { snap, value: next };
    return next;
  }, [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Project one reading through a selector with deep-equality memoization. */
export function useReadingSlice<T, S>(
  request: ReadingRequest | null,
  select: (reading: Reading<T>) => S,
): S {
  const reading = useReading<T>(request);
  const held = useRef<S | undefined>(undefined);
  const next = select(reading);
  if (held.current !== undefined && deepEqual(held.current, next)) return held.current;
  held.current = next;
  return next;
}

/* -- Shell cut store (for places, notices, runs, navigation) ------------------------------- */

const SHELL_REQUEST: ReadingRequest = { kind: "shell" };

export function shellReadings() {
  const entry = getEntry(SHELL_REQUEST);
  const read = (): ShellCut | null => {
    const reading = projectSnapshot<ShellCut>(entry.snapshot.get(), entry.key);
    return previousOf(reading) ?? null;
  };
  return {
    read,
    latest: read,
    subscribe: (listener: (cut: ShellCut | null, fresh: boolean) => void) =>
      acquireEntry(SHELL_REQUEST, () => {
        const reading = projectSnapshot<ShellCut>(entry.snapshot.get(), entry.key);
        listener(previousOf(reading) ?? null, reading.state === "ready");
      }),
  };
}

/** Run `beat` on a fixed interval with exponential retry backoff on failure. */
export function followBeat(beat: () => Promise<unknown>, everyMs: number): () => void {
  let failures = 0;
  let stopped = false;
  let period: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const healthy = () => {
    clearTimeout(retry);
    period ??= setInterval(run, everyMs);
  };
  const run = () => {
    if (failures) clearTimeout(retry);
    else healthy();
    void beat().then(
      () => {
        failures = 0;
        if (!stopped) healthy();
      },
      () => {
        if (stopped) return;
        failures += 1;
        clearInterval(period);
        period = undefined;
        retry = setTimeout(run, Math.min(30_000, everyMs * 2 ** Math.min(failures - 1, 4)));
      },
    );
  };
  run();
  return () => {
    stopped = true;
    clearInterval(period);
    clearTimeout(retry);
  };
}

/* -- Inventory: the open documents the host tracks, fused with the SDK census -------------- */

export interface SessionInventory {
  sessionId: string;
  processId: number | null;
  processStartUtcUnixMs?: number | null;
  lane: Lane | null;
  sdkSessionId?: string;
  year?: string;
  custody: Custody | null;
  activeDocumentId?: string;
  activeDocumentTitle?: string;
  openDocumentCount: number;
  openDocuments?: BridgeSessionListEntry["openDocuments"];
  observedAtUnixMs?: number;
}

const CUSTODIES: readonly Custody[] = ["controlled", "observed"];
const LANES: readonly Lane[] = ["dev", "installed"];

export function inventoryOf(entriesList: readonly BridgeSessionListEntry[]): SessionInventory[] {
  return entriesList
    .filter((e) => e.connected)
    .map((e) => ({
      sessionId: e.sessionId,
      processId: e.processId ?? null,
      processStartUtcUnixMs: e.processStartUtcUnixMs ?? null,
      lane: LANES.find((l) => l === e.lane) ?? null,
      sdkSessionId: e.sdkSessionId ?? undefined,
      year: e.revitVersion ?? undefined,
      custody: CUSTODIES.find((c) => c === e.custody) ?? null,
      activeDocumentId: e.activeDocumentCloudModelGuid ?? e.activeDocumentPath ?? undefined,
      activeDocumentTitle: e.activeDocumentTitle ?? undefined,
      observedAtUnixMs: e.activeDocumentObservedAtUnixMs ?? undefined,
      openDocumentCount: e.openDocumentCount,
      openDocuments: e.openDocuments,
    }));
}

export const useInventory = (enabled = true) =>
  useReading<{ sessions: BridgeSessionListEntry[] }>(enabled ? { kind: "inventory" } : null);

export function targetInventory(
  reading: Reading<{ sessions: BridgeSessionListEntry[] }>,
): TargetInventory {
  const seen = previousOf(reading);
  if (reading.state === "failed" && !seen) return { kind: "failed", message: reading.message };
  if (!seen) return { kind: "checking" };
  const sessions: Extract<TargetInventory, { kind: "ready" }>["sessions"] = {};
  for (const session of seen.sessions) {
    sessions[session.sessionId] =
      !session.connected || session.openDocuments == null
        ? { kind: "checking" }
        : {
            kind: "ready",
            values: session.openDocuments.map((doc) => ({
              openId: doc.openId,
              key: documentKeySchema.safeParse(doc.key).data ?? null,
              fence: doc.fence ?? null,
              address: addressSchema.safeParse(doc.address).data ?? null,
              kind: doc.isFamilyDocument ? ("family" as const) : ("project" as const),
            })),
          };
  }
  return { kind: "ready", sessions };
}

export type FieldOptionsData = HostOpResponse<"revit.catalog.field-options">;

export const useFieldOptionsReading = (
  target: DocumentKey | null | undefined,
  key: string | undefined,
  context: Record<string, string> = {},
): Reading<FieldOptionsData> =>
  useReading<FieldOptionsData>(
    target && key
      ? {
          kind: "field-options",
          target,
          key,
          context,
        }
      : null,
  );

export function retainTargetInventory(
  next: TargetInventory,
  last: TargetInventory,
): TargetInventory {
  if (next.kind !== "ready") return last.kind === "ready" ? last : next;
  if (last.kind !== "ready") return next;
  return {
    kind: "ready",
    sessions: Object.fromEntries(
      Object.entries(next.sessions).map(([id, value]) => [
        id,
        value.kind === "checking" ? (last.sessions[id] ?? value) : value,
      ]),
    ),
  };
}

/** Poll a reading on a slow interval while `active` is true (e.g. an in-flight agent run). */
export function usePollReading(request: ReadingRequest | null, active: boolean, everyMs = 1500) {
  const key = request ? readingKey(request) : null;
  const reqRef = useRef(request);
  reqRef.current = request;
  useEffect(() => {
    if (!active || !key || !reqRef.current) return;
    const id = setInterval(() => {
      if (reqRef.current) dirty(reqRef.current);
    }, everyMs);
    return () => clearInterval(id);
  }, [active, key, everyMs]);
}
