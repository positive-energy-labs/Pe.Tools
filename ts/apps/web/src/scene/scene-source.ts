/**
 * One scene source per selection. A picture asks for exactly one immutable PSC1 scene:
 * - `digest`: a scene already named by its SHA-256 (a pin, a compare side, a retained observation);
 * - `query`: a `space.query` scene question, the engine's own projection over retained evidence. Live,
 *   the host captures what the engine lacks, once (the named focus, or the engine's `neededBox`);
 *   under a History point the saved answer comes back unchanged, so a point shows the scene seen.
 * Either way the bytes come from `/pe/space/scenes/:id/artifact`, decode once, and stay in the bounded
 * `sceneCache` (512 MB / 32 scenes). The last subscriber owns cancellation, StrictMode reconnects
 * included; an inactive source holds neither buffers nor request descriptors.
 */
import { useMemo, useSyncExternalStore } from "react";
import { HostCallError, REVIT_BUSY, type OpRequestOf } from "@pe/host-contracts/operation-types";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { callHostRpc } from "#/host/client";
import { decodeScene, SCENE_FORMAT, type Psc1Metadata } from "./psc1";
import { sceneCache } from "./scene-cache";

const SHA256 = /^[a-f0-9]{64}$/;

/** The web's one door to Pe.Space: every dated question (scene, clearance, …) goes through here. */
export type SpaceAsk = OpRequestOf<"space.query">;
export const askSpace = (request: SpaceAsk, signal?: AbortSignal) =>
  callHostRpc("space.query", request, { signal });

export type SceneAsk =
  | { readonly kind: "digest"; readonly id: string }
  | {
      readonly kind: "query";
      /** The live revision, or the History point: a scene question's answer moves with either. */
      readonly revision: string | number;
      readonly request: SpaceAsk & { question: { kind: "scene" } };
    };
/** Which scene answered, and the observation it was drawn from (none for a bare digest). */
type SceneReceipt = { readonly id: string; readonly observationId: string | null };
type Decoded = { metadata: Psc1Metadata; positions: Float32Array; meshes: SceneMeshes };
type Snapshot =
  | { state: "pending" }
  | { state: "ready"; data: Decoded; receipt: SceneReceipt }
  | { state: "failed"; error: unknown };
const PENDING: Snapshot = { state: "pending" };

/** Revit's busy refusal (`revit.busy`: the host's capture inside a live ask was never dispatched)
 * is transient: ask again after 1 s, doubling to 15 s, while the reader remains subscribed. Any
 * other refusal or failure is final. */
const BUSY_RETRY_FIRST_MS = 1_000;
const BUSY_RETRY_CEILING_MS = 15_000;
const isBusy = (error: unknown) =>
  error instanceof HostCallError &&
  (error.problem?.refusal as { code?: unknown } | undefined)?.code === REVIT_BUSY;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), fail(signal.reason)), {
      once: true,
    });
  });

/** A scene question's answer, so a returning reader does not ask again for the same revision. */
const receipts = new Map<string, SceneReceipt>();
const sources = new Map<string, Source>();
const identity = (ask: SceneAsk) =>
  ask.kind === "digest"
    ? `digest:${ask.id}`
    : JSON.stringify([SCENE_FORMAT, ask.revision, ask.request]);

class SceneUnavailable extends Error {}

async function fetchScene(id: string, signal: AbortSignal): Promise<Decoded> {
  if (!SHA256.test(id)) throw Error("Scene id must be a SHA-256 artifact id");
  const resident = sceneCache.getDecoded<Decoded>(id);
  if (resident) return resident;
  // Retained bytes are durable on the host; browser HTTP cache and GPU scopes are separate layers.
  const response = await hostFetch(`/pe/space/scenes/${id}/artifact`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw new SceneUnavailable(
      `Scene ${id.slice(0, 8)} unavailable (${response.status}): its bytes are missing.`,
    );
  const buffer = await response.arrayBuffer();
  signal.throwIfAborted();
  const { metadata, meshes } = decodeScene(buffer);
  return sceneCache.putDecoded(id, { metadata, positions: meshes.positions, meshes });
}

class Source {
  private listeners = new Set<() => void>();
  private current: Snapshot = PENDING;
  private abort: AbortController | null = null;
  constructor(
    private readonly ask: SceneAsk,
    private readonly key: string,
  ) {}
  private known(): SceneReceipt | undefined {
    return this.ask.kind === "digest"
      ? { id: this.ask.id, observationId: null }
      : receipts.get(this.key);
  }
  read = (): Snapshot => {
    if (this.abort) return this.current;
    // Unsubscribed: answer from the cache alone, keeping the snapshot stable for React.
    const receipt = this.known();
    const data = receipt && sceneCache.getDecoded<Decoded>(receipt.id);
    if (!data) this.current = PENDING;
    else if (this.current.state !== "ready" || this.current.data !== data)
      this.current = { state: "ready", data, receipt: receipt! };
    return this.current;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.abort) this.start();
    return () => {
      this.listeners.delete(listener);
      queueMicrotask(() => {
        if (this.listeners.size) return;
        this.abort?.abort();
        this.abort = null;
        this.current = PENDING;
        if (sources.get(this.key) === this) sources.delete(this.key);
      });
    };
  };
  private start() {
    const abort = new AbortController();
    this.abort = abort;
    const publish = (snapshot: Snapshot) => {
      if (abort.signal.aborted) return;
      this.current = snapshot;
      for (const listener of this.listeners) listener();
    };
    const remembered = this.ask.kind === "query" ? this.known() : undefined;
    const draw = async (receipt: SceneReceipt) =>
      publish({ state: "ready", data: await fetchScene(receipt.id, abort.signal), receipt });
    void this.resolve(abort.signal)
      .then((receipt) =>
        draw(receipt).catch(async (error: unknown) => {
          // A remembered answer whose bytes the host no longer serves: ask once more (the host
          // draws a saved scene again from its observation, or names the gap).
          if (!remembered || receipt !== remembered || !(error instanceof SceneUnavailable))
            throw error;
          receipts.delete(this.key);
          await draw(await this.resolve(abort.signal));
        }),
      )
      .catch((error: unknown) => publish({ state: "failed", error }));
  }
  private remember(receipt: SceneReceipt) {
    receipts.delete(this.key);
    receipts.set(this.key, receipt);
    if (receipts.size > 32) receipts.delete(receipts.keys().next().value!);
    return receipt;
  }
  private async resolve(signal: AbortSignal): Promise<SceneReceipt> {
    const known = this.known();
    if (known || this.ask.kind === "digest") return known!;
    // Let selection replacement release the previous subscription before the host may ask Revit.
    await Promise.resolve();
    const result = await askWhileBusy(this.ask.request, signal);
    if (result.kind !== "scene" || !result.answer)
      throw Error(`No scene: ${JSON.stringify(result.gap ?? result.status)}`);
    return this.remember({
      id: result.answer.artifact.id,
      observationId: result.provenance?.observationId ?? null,
    });
  }
}

async function askWhileBusy(request: SpaceAsk, signal: AbortSignal) {
  for (let delay = BUSY_RETRY_FIRST_MS; ; delay = Math.min(BUSY_RETRY_CEILING_MS, delay * 2)) {
    signal.throwIfAborted();
    try {
      // /call disconnect releases this joiner; the host sends op.cancel when the last leaves.
      return await askSpace(request, signal);
    } catch (error) {
      if (!isBusy(error)) throw error;
      await sleep(delay, signal);
    }
  }
}

export type SourceRead = {
  meshes: SceneMeshes | null;
  metadata: Psc1Metadata | null;
  receipt: SceneReceipt | null;
  /** Why there are no meshes: the capture or the artifact failed; null otherwise. */
  error: unknown;
  pending: boolean;
};
const IDLE: SourceRead = {
  meshes: null,
  metadata: null,
  receipt: null,
  error: null,
  pending: false,
};
const none = () => null;
const unsubscribed = () => () => {};

/** React declares the one scene it shows and subscribes; the shared source executes it. */
export function useSceneSource(ask: SceneAsk | null): SourceRead {
  const key = ask && identity(ask);
  const source = useMemo(() => {
    if (!ask || !key) return null;
    let found = sources.get(key);
    if (!found) sources.set(key, (found = new Source(ask, key)));
    return found;
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const snapshot = useSyncExternalStore(
    source?.subscribe ?? unsubscribed,
    source?.read ?? none,
    source?.read ?? none,
  );
  if (!snapshot) return IDLE;
  return snapshot.state === "ready"
    ? {
        ...IDLE,
        meshes: snapshot.data.meshes,
        metadata: snapshot.data.metadata,
        receipt: snapshot.receipt,
      }
    : snapshot.state === "failed"
      ? { ...IDLE, error: snapshot.error }
      : { ...IDLE, pending: true };
}
