/**
 * Environment and shell resource readings over `POST /pe/reading` + `#/work/feed` (canonical deps).
 * Chrome reads the same mounted seed as its route when `?fixture=` is active.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  addressSchema,
  documentKeySchema,
  feedDep,
  readingKey,
  shellTransferSchema,
  staleUnder,
  workKey,
  type DocumentKey,
  type FeedDep,
  type FeedFact,
  type Reading,
  type ReadingRequest,
  type ShellCut,
  type TargetInventory,
} from "@pe/host-contracts/agent";
import type { Custody, Lane } from "@pe/host-contracts/contracts";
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

function resourceDeps(request: ReadingRequest): readonly FeedDep[] {
  switch (request.kind) {
    case "machine":
      return [feedDep.machine];
    case "inventory":
    case "capabilities":
      return [feedDep.inventory];
    case "shell":
      return [feedDep.shell];
    case "field-options":
      return [feedDep.inventory, feedDep.document(request.target)];
    case "thread-work":
      return [feedDep.inventory, feedDep.shell];
    case "receipts": {
      const target =
        request.target ??
        (request.scope?.target?.kind === "document" ? request.scope.target.key : undefined);
      return target ? [feedDep.receipts(target), feedDep.shell] : [feedDep.shell];
    }
    case "work":
      return [feedDep.work(workKey(request))];
    default:
      return [feedDep.shell];
  }
}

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
  readonly deps: readonly FeedDep[];
  reading: Reading<unknown>;
  seq: number;
  refs: number;
  readonly listeners: Set<() => void>;
  inflight: AbortController | null;
  arrived: FeedFact[];
  missed: boolean;
  stop?: () => void;
  reload(): void;
}

const entries = new Map<string, ResourceEntry>();

function getEntry(request: ReadingRequest): ResourceEntry {
  const key = readingKey(request);
  const existing = entries.get(key);
  if (existing) return existing;
  const entry: ResourceEntry = {
    key,
    deps: resourceDeps(request),
    reading: { state: "loading", requestId: key, deadline: Date.now() + 30_000 },
    seq: 0,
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
        .then(async (): Promise<Reading<unknown>> => {
          startedSeq = feed.seq ?? 0;
          const answer = await peClient.call(
            "reading.get",
            { body: request },
            {
              signal: controller.signal,
            },
          );
          if (!answer.ok) {
            const prev = previousOf(entry.reading);
            return {
              state: "failed",
              message: String(answer.error),
              ...(prev === undefined ? {} : { previous: prev }),
            };
          }
          const next = decodeResource(request, answer.value);
          return next.state === "ready" && typeof answer.changed === "boolean"
            ? { ...next, changed: answer.changed }
            : next;
        })
        .catch((error: unknown): Reading<unknown> => {
          const prev = previousOf(entry.reading);
          return {
            state: "failed",
            message: error instanceof Error ? error.message : String(error),
            ...(prev === undefined ? {} : { previous: prev }),
          };
        })
        .then((next) => {
          if (controller.signal.aborted) return;
          entry.inflight = null;
          entry.seq = startedSeq;
          const again = entry.missed || entry.arrived.some((fact) => staleUnder(entry, fact));
          entry.arrived = [];
          entry.missed = false;
          entry.reading = next;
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
  entry.refs += 1;
  entry.listeners.add(listener);
  if (entry.refs === 1) {
    entry.stop = feed.subscribe({
      fact(fact) {
        if (entry.inflight) entry.arrived.push(fact);
        else if (staleUnder(entry, fact)) entry.reload();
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
      entry.stop?.();
      entry.stop = undefined;
      entry.inflight?.abort();
      entry.inflight = null;
      entries.delete(entry.key);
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
  useResourceReading<{ sessions: BridgeSessionListEntry[] }>(
    enabled ? { kind: "inventory" } : null,
  );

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
              kind: doc.isFamilyDocument ? "family" : "project",
            })),
          };
  }
  return { kind: "ready", sessions };
}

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

export type FieldOptionsData = HostOpResponse<"revit.catalog.field-options">;

export const useFieldOptionsReading = (
  target: DocumentKey | null | undefined,
  key: string | undefined,
  context: Record<string, string> = {},
): Reading<FieldOptionsData> =>
  useResourceReading<FieldOptionsData>(
    target && key ? { kind: "field-options", target, key, context } : null,
  );
