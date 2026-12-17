/**
 * One scene source per selection. A picture asks for exactly one immutable PSC1 scene:
 * - `digest`: a scene already named by its SHA-256 (a pin, a compare side, a retained observation);
 * - `query`: a `space.query` scene question, the engine's own projection over retained evidence. Live,
 *   the host extends a reach once by the engine's `neededBox`; under a History point the document's
 *   saved answer comes back unchanged, so a point shows the scene that was seen.
 * Either way the bytes come from `/pe/space/scenes/:id/artifact`, decode once, and stay in the bounded
 * `sceneCache` (512 MB / 32 scenes). The last subscriber owns cancellation, StrictMode reconnects
 * included; an inactive source holds neither buffers nor request descriptors.
 */
import { useMemo, useSyncExternalStore } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import { HostCallError, type OpRequestOf } from "@pe/host-contracts/operation-types";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { callHostRpc } from "#/host/client";
import { decodeScene, SCENE_FORMAT, type Psc1Metadata } from "./psc1";
import { sceneCache } from "./scene-cache";

export type ContextRepresentation = RevitDetailSpaceScene.Req.SceneContextRepresentation;
const SHA256 = /^[a-f0-9]{64}$/;

/** `revit.detail.space-scene`'s request: the named host elements and, unless `focusOnly`, what is
 * around them. The representation is explicit; a focus-only read draws no detailed context. */
export const liveSceneRequest = (
  elementIds: readonly number[],
  focusOnly: boolean,
  contextPaddingFt: number,
  contextRepresentation: ContextRepresentation,
  maxTriangles = 1_500_000,
) => {
  if (elementIds.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw Error("Use positive host element ids separated by commas");
  if (focusOnly && !elementIds.length) throw Error("Choose host element ids to inspect");
  return {
    elementIds: [...elementIds],
    contextPaddingFt,
    maxTriangles,
    focusOnly,
    contextRepresentation:
      focusOnly && contextRepresentation !== "overview" ? "none" : contextRepresentation,
  } satisfies RevitDetailSpaceScene.Req.Request;
};
export type LiveSceneRequest = ReturnType<typeof liveSceneRequest>;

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
      /**
       * A live document with nothing retained yet answers `missing-observation`; `space.query` then
       * documents "capture it with revit.detail.space-scene first". This is that first capture, once,
       * and the question is asked again. Absent under a History point: nothing is acquired there.
       */
      readonly capture?: { readonly document: DocumentKey; readonly request: LiveSceneRequest };
    };
/** Which scene answered, and for a live capture the observation the host ingested it as. */
type SceneReceipt = { readonly id: string; readonly observationId: string | null };
type Decoded = { metadata: Psc1Metadata; positions: Float32Array; meshes: SceneMeshes };
type Snapshot =
  | { state: "pending" }
  | { state: "ready"; data: Decoded; receipt: SceneReceipt }
  | { state: "failed"; error: unknown };
const PENDING: Snapshot = { state: "pending" };

/** A refused Revit queue (`BridgeBusy`, not dispatched) is transient: resend after 1 s, doubling to
 * 15 s, while the reader remains subscribed. Any other refusal or failure is final. */
const BUSY_RETRY_FIRST_MS = 1_000;
const BUSY_RETRY_CEILING_MS = 15_000;
const isBridgeBusy = (error: unknown) =>
  error instanceof HostCallError && error.problem?.kind === "BridgeBusy";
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
    : JSON.stringify([SCENE_FORMAT, ask.revision, ask.request, !!ask.capture]);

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
    throw Error(`Scene ${id.slice(0, 8)} unavailable (${response.status}): its bytes are missing.`);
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
    void this.resolve(abort.signal)
      .then(async (receipt) =>
        publish({ state: "ready", data: await fetchScene(receipt.id, abort.signal), receipt }),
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
    // Let selection replacement release the previous subscription before native dispatch.
    await Promise.resolve();
    const { request, capture } = this.ask;
    let result = await askSpace(request, signal);
    if (result.status === "gap" && result.gap?.kind === "missing-observation" && capture) {
      await captureOnce(capture, signal);
      result = await askSpace(request, signal);
    }
    if (result.kind !== "scene" || !result.answer)
      throw Error(`No scene: ${JSON.stringify(result.gap ?? result.status)}`);
    return this.remember({
      id: result.answer.artifact.id,
      observationId: result.provenance?.observationId ?? null,
    });
  }
}

/** The document's first retained capture through `revit.detail.space-scene`, retried while Revit's
 * queue is busy; its own scene is not drawn, the engine's answer to the question is. */
async function captureOnce(
  { document, request }: NonNullable<Extract<SceneAsk, { kind: "query" }>["capture"]>,
  signal: AbortSignal,
) {
  for (let delay = BUSY_RETRY_FIRST_MS; ; delay = Math.min(BUSY_RETRY_CEILING_MS, delay * 2)) {
    signal.throwIfAborted();
    try {
      // /call disconnect releases this joiner; the host sends op.cancel when the last leaves.
      return await callHostRpc("revit.detail.space-scene", request, {
        documentKey: document,
        signal,
      });
    } catch (error) {
      if (!isBridgeBusy(error)) throw error;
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
