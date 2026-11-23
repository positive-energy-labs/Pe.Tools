import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import { canonicalRouteInput } from "../../../../packages/agent-contracts/src/route-doc";
/**
 * Host-owned resource snapshots, with a bounded wait and retained evidence. Hooks project the wire
 * onto the contract `Reading` so a View reads one vocabulary.
 *
 * A reading never feeds the page-wide busy sweep (ADR 0027 rule 9): pane heads say status.
 */
import {
  addressSchema,
  readingKey,
  documentKeySchema,
  type DocumentKey,
  type Reading,
  type ReadingFrame,
  type ReadingRequest,
  type TargetInventory,
} from "@pe/agent-contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { deepEqual } from "@tanstack/react-router";
import { useCallback, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import type { Custody, Lane } from "@pe/host-contracts/contracts";
import {
  bridgeSessionsListSchema,
  type BridgeSessionListEntry,
  type HostOpResponse,
} from "@pe/host-contracts/operation-types";
import { Schema, Exit } from "effect";
import { reportFault } from "#/host/diagnostics";
import { peReadings, shellReadings, type Readings } from "./resource-stream";

/** How long a subject may stay silent with no evidence before it fails. */
const SUBJECT_WAIT_S = 30;

const absent: Reading<never> = { state: "absent" };
const absentAtom = Atom.make<Reading<never>>(absent);

/**
 * Revit changed this Reading's document after the host served it. The host owns the mark; a
 * surface draws this and offers a re-read. A Reading that is not ready is not "changed".
 */
export const changedInRevit = (reading: Reading<unknown>): boolean =>
  reading.state === "ready" && reading.changed === true;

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

const shallowSame = (a: object, b: object) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key])
  );
};

/** One subject: publishes its projected Reading and returns its release. */
function subject(
  serialized: string,
  source: Readings,
  publish: (reading: Reading<unknown>) => void,
): () => void {
  const request = JSON.parse(serialized) as ReadingRequest;
  const deadline = Date.now() + SUBJECT_WAIT_S * 1000;
  let closed = false;
  let last: Reading<unknown> = absent;
  let previous: unknown;
  const emit = (next: Reading<unknown>) => {
    if (closed || shallowSame(next, last)) return;
    last = next;
    publish(next);
  };
  emit({ state: "loading", requestId: serialized, deadline });
  const timer = setTimeout(() => {
    if (previous !== undefined) return emit({ state: "stale", previous, reason: "disconnected" });
    reportFault(
      { code: "reading.timeout", elapsedMs: SUBJECT_WAIT_S * 1000, readingKind: request.kind },
      Error(`reading ${serialized}: the host sent nothing before its deadline`),
    );
    emit({
      state: "failed",
      message: `Source sent no answer after ${SUBJECT_WAIT_S}s; explicitly refresh to retry`,
    });
  }, SUBJECT_WAIT_S * 1000);
  const accept = (frame: (ReadingFrame & { stale?: boolean }) | { kind: "stale"; key: string }) => {
    if (closed) return;
    if (frame.kind === "snapshot") {
      const decoded =
        request.kind === "inventory"
          ? Schema.decodeUnknownExit(bridgeSessionsListSchema)(frame.value)
          : null;
      if (decoded && Exit.isFailure(decoded)) {
        clearTimeout(timer);
        return emit({ state: "failed", message: "Host inventory does not decode.", previous });
      }
      previous = decoded && Exit.isSuccess(decoded) ? decoded.value : frame.value;
      if (frame.stale) return emit({ state: "stale", previous, reason: "disconnected" });
      clearTimeout(timer);
      emit({
        state: "ready",
        observation: previous,
        ...(frame.changed === undefined ? {} : { changed: frame.changed }),
      });
    } else if (frame.kind === "failure") {
      clearTimeout(timer);
      emit({
        state: "failed",
        message: frame.error,
        ...(previous === undefined ? {} : { previous }),
      });
    } else if ((frame.kind === "gap" || frame.kind === "stale") && last.state !== "failed") {
      emit(
        previous !== undefined
          ? { state: "stale", previous, reason: frame.kind === "gap" ? "gap" : "disconnected" }
          : frame.kind === "gap"
            ? absent
            : { state: "loading", requestId: serialized, deadline },
      );
    }
  };
  const shared =
    source !== peReadings
      ? undefined
      : request.kind === "machine"
        ? "Machine"
        : request.kind === "inventory"
          ? "Inventory"
          : request.kind === "threads"
            ? "Threads"
            : undefined;
  const key = readingKey(request);
  const release = shared
    ? shellReadings(source).subscribe((cut, fresh) => {
        if (!fresh) return accept({ kind: "stale", key });
        const outcome = cut?.[shared].outcome;
        if (outcome?.kind === "failure")
          return accept({ kind: "failure", key, error: outcome.error });
        if (!outcome) return;
        const field = shared === "Inventory" ? "sessions" : shared === "Threads" ? "heads" : null;
        const value = outcome.value;
        if (!field) return accept({ kind: "snapshot", key, value });
        if (typeof value !== "object" || value === null || !(field in value))
          return accept({ kind: "failure", key, error: "Shell reading does not decode." });
        const projected: unknown = Reflect.get(value, field);
        accept({ kind: "snapshot", key, value: projected });
      })
    : source.subscribe(request, accept);
  return () => {
    closed = true;
    clearTimeout(timer);
    release();
  };
}

const families = new WeakMap<Readings, (key: string) => Atom.Atom<Reading<unknown>>>();
const makeAtoms = (source: Readings) => {
  const family = Atom.family((serialized: string) =>
    Atom.make<Reading<unknown>>((get) => {
      let reading: Reading<unknown> = absent;
      let ready = false;
      get.addFinalizer(
        subject(serialized, source, (next) => {
          reading = next;
          if (ready) get.setSelf(next);
        }),
      );
      ready = true;
      return reading;
    }).pipe(Atom.setIdleTTL(0)),
  );
  return (key: string) => family(key);
};

/** One atom per subject, shared by every reader, over one engine node. */
export function readingAtom<T = unknown>(
  request: ReadingRequest,
  source: Readings = peReadings,
): Atom.Atom<Reading<T>> {
  let family = families.get(source);
  if (!family) {
    family = makeAtoms(source);
    families.set(source, family);
  }
  return family(canonicalRouteInput(resourceReadingSchema.parse(request))) as Atom.Atom<Reading<T>>;
}

const atomOf = <T>(request: ReadingRequest | null, source: Readings) =>
  request ? readingAtom<T>(request, source) : (absentAtom as Atom.Atom<Reading<T>>);

/** A component's Reading. The request is keyed by subject, so a new object is not a new atom. */
export function useReading<T = unknown>(
  request: ReadingRequest | null,
  source: Readings = peReadings,
): Reading<T> {
  const key = request ? canonicalRouteInput(resourceReadingSchema.parse(request)) : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const atom = useMemo(() => atomOf<T>(request, source), [key, source]);
  return useAtomValue(atom);
}

/**
 * The slice of a Reading a component uses. A frame that leaves the slice structurally equal does
 * not notify, so a poll that moved other fields re-renders nobody here.
 */
export function useReadingSlice<T, S>(
  request: ReadingRequest | null,
  select: (reading: Reading<T>) => S,
  source: Readings = peReadings,
): S {
  const key = request ? canonicalRouteInput(resourceReadingSchema.parse(request)) : null;
  const selectRef = useRef(select);
  selectRef.current = select;
  const registry = useContext(RegistryContext);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const atom = useMemo(() => atomOf<T>(request, source), [key, source]);
  const held = useRef<{ value: S } | undefined>(undefined);
  const subscribe = useCallback(
    (notify: () => void) => registry.subscribe(atom, notify),
    [registry, atom],
  );
  const snapshot = useCallback(() => {
    const value = selectRef.current(registry.get(atom));
    if (held.current && deepEqual(held.current.value, value, { ignoreUndefined: false }))
      return held.current.value;
    held.current = { value };
    return value;
  }, [registry, atom]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/* -- host-status: one subject, one cadence, both the gate read and the lamp ---------------- */

export interface PeInfo {
  controllerId?: string;
  capabilities: { revit?: boolean } & Record<string, unknown>;
  world?: unknown;
  bridgeIsConnected: boolean;
}

/** The `host-status` slice a component uses; see `useReadingSlice`. */
export const useHostStatusSlice = <S>(select: (reading: Reading<PeInfo>) => S, enabled = true): S =>
  useReadingSlice<PeInfo, S>(enabled ? { kind: "host-status" } : null, select);

/* -- Inventory: the open documents the host tracks, fused with the SDK census -------------- */

/** One Revit process incarnation, as observed by the broker. */
export interface SessionInventory {
  /** The BROKER's id: hash(pid + processStartUtc). Not the pe-revit session id. */
  sessionId: string;
  processId: number | null;
  processStartUtcUnixMs?: number | null;
  lane: Lane | null;
  /** The id `pe-revit session list` prints, when this payload was launched by pe-revit. */
  sdkSessionId?: string;
  year?: string;
  /** Disclosed by the broker. The UI never re-implements the SDK's `observed` refusal. */
  custody: Custody | null;
  activeDocumentId?: string;
  activeDocumentTitle?: string;
  openDocumentCount: number;
  openDocuments?: BridgeSessionListEntry["openDocuments"];
  documentKey?: string;
  observedAtUnixMs?: number;
}

const CUSTODIES: readonly Custody[] = ["controlled", "observed"];
const LANES: readonly Lane[] = ["dev", "installed"];

/** Wire entry (bridge.sessions.list) into inventory. Disconnected entries are not targets. */
export function inventoryOf(entries: readonly BridgeSessionListEntry[]): SessionInventory[] {
  return entries
    .filter((e) => e.connected)
    .map((e) => ({
      sessionId: e.sessionId,
      processId: e.processId ?? null,
      processStartUtcUnixMs: e.processStartUtcUnixMs ?? null,
      // Anything outside the SDK's union is no lane at all, not an invented "unknown" member.
      lane: LANES.find((l) => l === e.lane) ?? null,
      sdkSessionId: e.sdkSessionId ?? undefined,
      year: e.revitVersion ?? undefined,
      // Missing disclosure grants no custody fact.
      custody: CUSTODIES.find((c) => c === e.custody) ?? null,
      activeDocumentId: e.activeDocumentCloudModelGuid ?? e.activeDocumentPath ?? undefined,
      activeDocumentTitle: e.activeDocumentTitle ?? undefined,
      observedAtUnixMs: e.activeDocumentObservedAtUnixMs ?? undefined,
      openDocumentCount: e.openDocumentCount,
      openDocuments: e.openDocuments,
    }));
}

/** The tracked open-document inventory, as the broker publishes it. */
export const useInventory = (enabled = true) =>
  useReading<{ sessions: BridgeSessionListEntry[] }>(enabled ? { kind: "inventory" } : null);

/**
 * The one Reading, as the one Target resolver reads it. A Reading that has not yet observed is
 * `checking`; a failed Reading says why; nothing here invents a session the host did not report.
 */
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

/** A value domain's options (the `revit.catalog.field-options` answer). */
export type FieldOptionsData = HostOpResponse<"revit.catalog.field-options">;

/**
 * The one door to a field's options: an `x-options.key` read from one named document, with the
 * context values its `dependsOn` names. No document or no key reads nothing. A LiveDocument key's
 * Reading carries Revit's change mark (`changedInRevit`).
 */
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

/** Refetch gaps retain facts; only an observed close or absent session revokes them. */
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
