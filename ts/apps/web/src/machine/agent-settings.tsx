import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Schema } from "effect";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { AgentModels } from "@pe/agent-contracts/pea-session";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { useEnvironmentReading } from "#/host/environment-state";
import { peClient } from "#/host/pe-client";
import { peReadings } from "#/host/resource-stream";
import { ProviderSettings } from "./provider-settings";
import {
  needsAgentSettingsPolling,
  type OfferedModel,
  type OfferedModelsState,
} from "./provider-model";

const decodeModels = Schema.decodeUnknownOption(AgentModels);

export function useOfferedModelsReading(remote: boolean): {
  readonly state: OfferedModelsState;
  readonly models: readonly OfferedModel[] | undefined;
} {
  const { reading } = useEnvironmentReading(remote ? MODELS_REQUEST : null);
  if (!remote) return { state: "ready", models: undefined };
  if (reading.state === "failed") {
    // Never count a retained model list from before a failed read.
    return { state: "failed", models: undefined };
  }
  if (reading.state === "ready") {
    const decoded = decodeModels(reading.observation);
    return decoded._tag === "Some"
      ? { state: "ready", models: decoded.value.models }
      : { state: "failed", models: undefined };
  }
  if (reading.state === "stale") {
    const decoded = decodeModels(reading.previous);
    return decoded._tag === "Some"
      ? { state: "stale", models: decoded.value.models }
      : { state: "checking", models: undefined };
  }
  if (reading.state === "loading" && reading.previous !== undefined) {
    const decoded = decodeModels(reading.previous);
    if (decoded._tag === "Some") return { state: "stale", models: decoded.value.models };
  }
  return { state: "checking", models: undefined };
}

export function useOfferedModels(remote: boolean): readonly OfferedModel[] | undefined {
  return useOfferedModelsReading(remote).models;
}

interface AgentSettingsState {
  readonly snapshot: AgentSettingsSnapshot | null | undefined;
  readonly error: boolean;
  readonly stale: boolean;
  readonly hostWorkNotice: string | null;
}

const POLL_MS = 1500;
const MODELS_REQUEST = { kind: "agent-models" } as const;

let current: AgentSettingsState = {
  snapshot: undefined,
  error: false,
  stale: false,
  hostWorkNotice: null,
};
let revision = 0;
let inFlightSaves = 0;
let hadConcurrentSaves = false;
let subscribers = 0;
let inflight: AbortController | undefined;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeModels: (() => void) | undefined;
let unsubscribeResync: (() => void) | undefined;
let listeningFocus = false;
const listeners = new Set<() => void>();

function linkAbortSignals(local: AbortController, external?: AbortSignal): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    local.abort(external.reason);
    return () => {};
  }
  const onAbort = () => local.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

export function setHostSetupWorkNotice(notice: string | null) {
  if (current.hostWorkNotice === notice) return;
  current = { ...current, hostWorkNotice: notice };
  emit();
}

function emit() {
  for (const listener of listeners) listener();
}

function clearTimer() {
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
}

function schedulePoll() {
  clearTimer();
  if (subscribers === 0) return;
  if (!needsAgentSettingsPolling(current.snapshot, current.error)) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void fetchAgentSettings();
  }, POLL_MS);
}

async function fetchAgentSettings(
  signal?: AbortSignal,
): Promise<AgentSettingsSnapshot | null | undefined> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (inFlightSaves > 0 && !signal) return current.snapshot;
  if (!signal) inflight?.abort();
  const controller = new AbortController();
  const unlink = linkAbortSignals(controller, signal);
  if (!signal) inflight = controller;
  const observed = revision;
  try {
    const next = await peClient.call("agent-settings.get", {}, { signal: controller.signal });
    if (!controller.signal.aborted && revision === observed) {
      current = { ...current, snapshot: next, error: false, stale: false };
      emit();
    }
    return next;
  } catch (caught) {
    if (signal?.aborted) throw caught;
    if (!controller.signal.aborted && revision === observed) {
      current = { ...current, error: true, stale: true };
      emit();
    }
    return current.snapshot;
  } finally {
    unlink();
    if (inflight === controller) inflight = undefined;
    schedulePoll();
  }
}

async function applyAgentSettingsAct(
  body: AgentSettingsAct,
  signal?: AbortSignal,
): Promise<AgentSettingsSnapshot> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  inFlightSaves += 1;
  if (inFlightSaves > 1) hadConcurrentSaves = true;
  const myRevision = ++revision;
  clearTimer();
  inflight?.abort();
  try {
    const next = await peClient.call(
      "agent-settings.act",
      { body },
      signal ? { signal } : undefined,
    );
    if (!hadConcurrentSaves && revision === myRevision) {
      current = { ...current, snapshot: next, error: false, stale: false };
      emit();
    }
    return next;
  } finally {
    inFlightSaves = Math.max(0, inFlightSaves - 1);
    if (inFlightSaves === 0) {
      if (hadConcurrentSaves) {
        hadConcurrentSaves = false;
        void fetchAgentSettings();
      } else {
        schedulePoll();
      }
    }
  }
}

function onWindowFocus() {
  if (subscribers > 0 && document.visibilityState !== "hidden") {
    void fetchAgentSettings();
  }
}

function attachSharedTransport() {
  if (!unsubscribeModels) {
    let seenFirst = false;
    unsubscribeModels = peReadings.subscribe(MODELS_REQUEST, (frame) => {
      if (
        frame.kind === "failure" ||
        frame.kind === "gap" ||
        frame.kind === "stale" ||
        (frame.kind === "snapshot" && frame.stale)
      ) {
        if (!current.stale) {
          current = { ...current, stale: true };
          emit();
        }
        return;
      }
      if (frame.kind !== "snapshot") return;
      // The initial mount already issues a direct read; subsequent model stream updates (sidecar
      // recycle, gateway model changes, provider install completion) or recovery after staleness
      // trigger an immediate refresh.
      if (!seenFirst && !current.stale) {
        seenFirst = true;
        return;
      }
      seenFirst = true;
      void fetchAgentSettings();
    });
  }
  if (!unsubscribeResync) {
    unsubscribeResync = peReadings.onResync(() => {
      void fetchAgentSettings();
    });
  }
  if (!listeningFocus && typeof window !== "undefined") {
    listeningFocus = true;
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onWindowFocus);
  }
  void fetchAgentSettings();
}

function detachSharedTransport() {
  clearTimer();
  inflight?.abort();
  inflight = undefined;
  unsubscribeModels?.();
  unsubscribeModels = undefined;
  unsubscribeResync?.();
  unsubscribeResync = undefined;
  if (listeningFocus && typeof window !== "undefined") {
    listeningFocus = false;
    window.removeEventListener("focus", onWindowFocus);
    document.removeEventListener("visibilitychange", onWindowFocus);
  }
}

function subscribeStore(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getStoreSnapshot = () => current;

/** Reset shared state between isolated jsdom tests. */
export function resetAgentSettingsStoreForTests() {
  detachSharedTransport();
  current = { snapshot: undefined, error: false, stale: false, hostWorkNotice: null };
  revision = 0;
  inFlightSaves = 0;
  hadConcurrentSaves = false;
  subscribers = 0;
}

/**
 * Shared agent-settings reading across Settings header, Settings body, and Chat setup.
 * Event-driven via the `agent-models` SSE stream plus window focus; polls at 1.5 s only while an
 * install, sign-in, update, or pending route change is in flight.
 */
export function useAgentSettings(remote: boolean) {
  const state = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);
  useEffect(() => {
    if (!remote) return;
    subscribers += 1;
    if (subscribers === 1) attachSharedTransport();
    else void fetchAgentSettings();
    return () => {
      subscribers = Math.max(0, subscribers - 1);
      if (subscribers === 0) detachSharedTransport();
    };
  }, [remote]);

  const apply = useCallback(
    (body: AgentSettingsAct, signal?: AbortSignal) => applyAgentSettingsAct(body, signal),
    [],
  );

  const refresh = useCallback((signal?: AbortSignal) => fetchAgentSettings(signal), []);

  return {
    snapshot: remote ? state.snapshot : undefined,
    error: remote ? state.error : false,
    stale: remote ? state.stale : false,
    hostWorkNotice: remote ? state.hostWorkNotice : null,
    apply,
    refresh,
  };
}

export function MachineAgentSettings({
  stale,
  remote,
  models,
  initialProviderId,
}: {
  stale: boolean;
  remote: boolean;
  models?: readonly OfferedModel[];
  initialProviderId?: string;
}) {
  const { snapshot, error, stale: streamStale, apply } = useAgentSettings(remote);
  if (!remote) return <OutcomeLine kind="refused" label="Agent settings require the host" />;
  if (!snapshot) {
    return error || snapshot === null ? (
      <OutcomeLine kind="error" label="Agent settings unavailable" />
    ) : (
      <OutcomeLine kind="busy" label="Reading agent settings" />
    );
  }
  return (
    <ProviderSettings
      snapshot={snapshot}
      disabled={stale || error || streamStale}
      staleError={error || streamStale ? "Waiting for current provider status" : undefined}
      models={models}
      initialProviderId={initialProviderId}
      apply={async (act) => {
        await apply(act);
      }}
    />
  );
}
