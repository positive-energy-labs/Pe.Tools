import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { browserSignOutPath, browserSignOutResult } from "@pe/agent-contracts/browser";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Schema } from "effect";
import { SetModelOutcome, type Lane, type LaneChoice } from "@pe/agent-contracts/pea-session";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Button } from "@pe/kit/lang/button";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import { decodeLaneReading, LANES_REQUEST, useLaneReading } from "#/host/agent-lanes";
import { peClient } from "#/host/pe-client";
import { previousOf } from "#/host/resource-state";
import { peReadings } from "#/host/resource-stream";
import { ProviderSettings } from "./provider-settings";
import { needsAgentSettingsPolling } from "./provider-model";

interface AgentSettingsState {
  readonly snapshot: AgentSettingsSnapshot | null | undefined;
  readonly error: boolean;
  readonly stale: boolean;
}

const POLL_MS = 1500;
const decodeSetModel = Schema.decodeUnknownSync(SetModelOutcome);

/** Saves where new chats start: the set-model act with no chat. Settings is its only caller. */
async function setNewChatModel(choice: LaneChoice) {
  const outcome = decodeSetModel(await peClient.call("agent-session.set-model", { body: choice }));
  if (!outcome.ok) throw new Error(outcome.detail);
}

let current: AgentSettingsState = {
  snapshot: undefined,
  error: false,
  stale: false,
};
let revision = 0;
let inFlightSaves = 0;
let hadConcurrentSaves = false;
let subscribers = 0;
let checkingEngines = false;
let inflight: AbortController | undefined;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeLanes: (() => void) | undefined;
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
  if (!needsAgentSettingsPolling(current.snapshot, current.error, checkingEngines)) return;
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

export async function applyAgentSettingsAct(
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
  if (!unsubscribeLanes) {
    let seenFirst = false;
    unsubscribeLanes = peReadings.subscribe(LANES_REQUEST, (frame) => {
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
      checkingEngines =
        decodeLaneReading(frame.value)?.lanes.some(({ state }) => state.is === "checking") ?? false;
      // The initial mount reads directly. Lane changes and recovery after staleness refresh it.
      if (!seenFirst && !current.stale) {
        seenFirst = true;
        schedulePoll();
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
  if (!listeningFocus && browserHasDocument()) {
    listeningFocus = true;
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onWindowFocus);
  }
  void fetchAgentSettings();
}

function detachSharedTransport() {
  checkingEngines = false;
  clearTimer();
  inflight?.abort();
  inflight = undefined;
  unsubscribeLanes?.();
  unsubscribeLanes = undefined;
  unsubscribeResync?.();
  unsubscribeResync = undefined;
  if (listeningFocus && browserHasDocument()) {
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
  current = { snapshot: undefined, error: false, stale: false };
  revision = 0;
  inFlightSaves = 0;
  hadConcurrentSaves = false;
  subscribers = 0;
}

/**
 * Shared agent-settings reading for the Settings page.
 * Event-driven via the `agent-lanes` SSE stream plus window focus; polls at 1.5 s only while an
 * install, sign-in, update, or status check is in flight.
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
    apply,
    refresh,
  };
}

export function MachineAgentSettings({
  stale,
  remote,
  lanes,
  initialProviderId,
}: {
  stale: boolean;
  remote: boolean;
  lanes?: readonly Lane[];
  initialProviderId?: string;
}) {
  const { snapshot, error, stale: streamStale, apply } = useAgentSettings(remote);
  const defaultChoice = previousOf(useLaneReading(remote))?.default;
  if (!remote) return <OutcomeLine kind="refused" label="Agent settings require the host" />;
  if (snapshot?.startup === "checking")
    return <OutcomeLine kind="busy" label="Waiting for engine choices" />;
  if (!snapshot) {
    return error || snapshot === null ? (
      <OutcomeLine kind="error" label="Agent settings unavailable" />
    ) : (
      <OutcomeLine kind="busy" label="Reading agent settings" />
    );
  }
  return (
    <>
      {snapshot.browserForcedOnByMachine ? (
        <OutcomeLine kind="advisory" label="A machine policy forces the engine’s browser on." />
      ) : null}
      <ProviderSettings
        snapshot={snapshot}
        disabled={stale || error || streamStale}
        staleError={error || streamStale ? "Waiting for current provider status" : undefined}
        lanes={lanes}
        defaultChoice={defaultChoice}
        initialProviderId={initialProviderId}
        choose={setNewChatModel}
        apply={async (act) => {
          await apply(act);
        }}
      />
      <BrowserSignOut />
    </>
  );
}

function BrowserSignOut() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const signOut = async () => {
    setBusy(true);
    setResult(undefined);
    try {
      const response = await hostFetch(browserSignOutPath, { method: "POST" });
      setResult(browserSignOutResult.parse(await response.json()));
    } catch {
      setResult({ ok: false, text: "Pea couldn’t sign out of its browser. Try again." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-2" aria-label="Pea browser">
      <Button label="Sign Pea out of all sites" onPress={signOut} busy={busy}>
        Sign Pea out of all sites
      </Button>
      {result ? <OutcomeLine kind={result.ok ? "receipt" : "refused"} label={result.text} /> : null}
    </div>
  );
}
