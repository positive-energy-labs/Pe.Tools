/**
 * One scene source per selection. Live observed pictures call `revit.detail.space-scene` directly
 * (`kind: "direct"`, single-read PSC1 into `HeavyReadCache`, matching main's picture path); History
 * points, proposed designs, crossings and Pea ask `space.query` (`kind: "query"`). Decoded scene
 * bytes are keyed strictly by the host-returned `PictureRef.id` SHA-256 in the bounded `sceneCache`
 * (768 MB / 32 scenes).
 */
import { useMemo, useSyncExternalStore } from "react";
import type { DocumentBasisRef, DocumentKey } from "@pe/host-contracts/agent";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import {
  HostCallError,
  type OpRequestOf,
  type OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { callHostRpc } from "#/host/client";
import { decodeScene, SCENE_FORMAT, type Psc1Metadata } from "./psc1";
import { sceneCache } from "./scene-cache";

export type ContextRepresentation = RevitDetailSpaceScene.Req.SceneContextRepresentation;
const SHA256 = /^[a-f0-9]{64}$/;

/** Normalized focus/representation intent passed from picture panes into `usePictureScene`. */
export const sceneFocusRequest = (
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
  };
};
export type SceneFocusRequest = ReturnType<typeof sceneFocusRequest>;

/** The web's door to `space.query`: every Space question except a live observed picture. */
export type SpaceAsk = OpRequestOf<"space.query">;
export const askSpace = (request: SpaceAsk, signal?: AbortSignal) =>
  callHostRpc("space.query", request, { signal });

export type SceneAsk =
  | { readonly kind: "digest"; readonly id: string }
  | {
      readonly kind: "direct";
      readonly document: DocumentKey;
      readonly revision: string | number;
      readonly request: SceneFocusRequest;
    }
  | {
      readonly kind: "query";
      /** History point or proposed design revision: re-asks the host when either changes. */
      readonly revision: string | number;
      readonly request: SpaceAsk & { question: { kind: "scene" } };
    };

/** How the host says it used evidence for an answer: observed, proposed, or rehearsed. */
type SpaceSelection = OpResponseOf<"space.query">["selection"];
/** What a picture is drawn from: observed reality or a proposed design, never a rehearsal. */
export type PicturedSelection = Exclude<SpaceSelection, { readonly origin: "rehearsed" }>;
/** The plain words for a rehearsal's picture, as the host refuses it (`rehearsal.scene-unavailable`). */
export const REHEARSAL_PICTURE_UNAVAILABLE =
  "Pictures of a rehearsal aren't available yet. Ask the rehearsal for sections instead.";

/**
 * The selection a scene answer may be drawn under. The host refuses a rehearsal's scene; should one
 * arrive anyway it is refused here in the same words, never drawn as observed or proposed. Every
 * origin is named, so a new one breaks compile until someone decides how it draws.
 */
export function pictured(selection: SpaceSelection): PicturedSelection {
  switch (selection.origin) {
    case "observed":
    case "proposed":
      return selection;
    case "rehearsed":
      throw Error(REHEARSAL_PICTURE_UNAVAILABLE);
    default:
      return selection satisfies never;
  }
}
/** Host-returned picture reference binding digest, observations, basis, omissions and the design
 * the host drew as one unit. `selection` is null for a bare digest (a pin's saved bytes). */
type PictureRef = {
  readonly id: string;
  readonly observationIds: readonly string[] | null;
  readonly basis: DocumentBasisRef | null;
  readonly omissions: readonly RevitDetailSpaceScene.Artifact.CoverageGap[];
  readonly selection: PicturedSelection | null;
};
type Decoded = { metadata: Psc1Metadata; positions: Float32Array; meshes: SceneMeshes };
type Snapshot =
  | { state: "pending" }
  | { state: "ready"; data: Decoded; receipt: PictureRef }
  | { state: "failed"; error: unknown };
const PENDING: Snapshot = { state: "pending" };

/** Transient Revit queue busy (`revit.busy`) backs off 1 s -> 15 s while subscribed. */
const BUSY_RETRY_FIRST_MS = 1_000;
const BUSY_RETRY_CEILING_MS = 15_000;
const LIVE_OBSERVED: PicturedSelection = {
  origin: "observed",
  intent: "live",
  point: null,
  alternative: null,
  laterEvidence: [],
};
const isRevitBusy = (error: unknown) =>
  error instanceof HostCallError &&
  (error.problem?.code === "revit.busy" ||
    error.problem?.problem === "revit.busy" ||
    error.problem?.kind === "revit.busy" ||
    (error.status === 503 && /\bbusy\b/i.test(error.message)));
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), fail(signal.reason)), {
      once: true,
    });
  });

const sources = new Map<string, Source>();
const directReceipts = new Map<string, PictureRef>();
const identity = (ask: SceneAsk) =>
  ask.kind === "digest"
    ? `digest:${ask.id}`
    : ask.kind === "direct"
      ? JSON.stringify([SCENE_FORMAT, "direct", ask.document, ask.revision, ask.request])
      : JSON.stringify([SCENE_FORMAT, ask.revision, ask.request]);

async function fetchScene(id: string, signal: AbortSignal): Promise<Decoded> {
  if (!SHA256.test(id)) throw Error("Scene id must be a SHA-256 artifact id");
  const resident = sceneCache.getDecoded<Decoded>(id);
  if (resident) return resident;
  const response = await hostFetch(`/pe/space/scenes/${id}/artifact`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw Error(`Scene ${id.slice(0, 8)} unavailable (${response.status}): its bytes are missing.`);
  const buffer = await response.arrayBuffer();
  signal.throwIfAborted();
  const { metadata, metadataBytes, meshes } = decodeScene(buffer);
  return sceneCache.putDecoded(id, {
    metadata,
    metadataBytes,
    positions: meshes.positions,
    meshes,
  });
}

async function retryWhileBusy<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let delay = BUSY_RETRY_FIRST_MS; ; delay = Math.min(BUSY_RETRY_CEILING_MS, delay * 2)) {
    signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      if (!isRevitBusy(error)) throw error;
      await sleep(delay, signal);
    }
  }
}

class Source {
  private listeners = new Set<() => void>();
  private current: Snapshot = PENDING;
  private abort: AbortController | null = null;
  constructor(
    private readonly ask: SceneAsk,
    private readonly key: string,
  ) {}
  read = (): Snapshot => {
    if (this.abort) return this.current;
    if (this.ask.kind === "digest") {
      const data = sceneCache.getDecoded<Decoded>(this.ask.id);
      if (data) {
        const receipt: PictureRef = {
          id: this.ask.id,
          observationIds: null,
          basis: null,
          omissions: [],
          selection: null,
        };
        if (this.current.state !== "ready" || this.current.data !== data)
          this.current = { state: "ready", data, receipt };
        return this.current;
      }
    }
    if (this.ask.kind === "direct") {
      const receipt = directReceipts.get(this.key);
      const data = receipt ? sceneCache.getDecoded<Decoded>(receipt.id) : undefined;
      if (receipt && data) {
        if (this.current.state !== "ready" || this.current.data !== data)
          this.current = { state: "ready", data, receipt };
        return this.current;
      }
    }
    this.current = PENDING;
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
    const load = async (): Promise<Snapshot> => {
      const receipt = await this.resolve(abort.signal);
      return { state: "ready", data: await fetchScene(receipt.id, abort.signal), receipt };
    };
    // The Host keeps a direct picture only in its bounded cache, with no recipe to re-draw it: once
    // both caches dropped a remembered picture, forget it and read Revit once more.
    const remembered = this.ask.kind === "direct" && directReceipts.has(this.key);
    void load()
      .catch((error: unknown) => {
        if (!remembered || abort.signal.aborted) throw error;
        directReceipts.delete(this.key);
        return load();
      })
      .then(publish, (error: unknown) => publish({ state: "failed", error }));
  }
  private async resolve(signal: AbortSignal): Promise<PictureRef> {
    if (this.ask.kind === "digest")
      return { id: this.ask.id, observationIds: null, basis: null, omissions: [], selection: null };
    if (this.ask.kind === "direct") {
      const cached = directReceipts.get(this.key);
      if (cached) return cached;
      await Promise.resolve();
      const ask = this.ask;
      const result = await retryWhileBusy(
        () =>
          callHostRpc(
            "revit.detail.space-scene",
            { ...ask.request, picture: true },
            { documentKey: ask.document, signal },
          ),
        signal,
      );
      const receipt: PictureRef = {
        id: result.id,
        observationIds: null,
        basis: null,
        omissions: [],
        selection: LIVE_OBSERVED,
      };
      directReceipts.set(this.key, receipt);
      if (directReceipts.size > 32) directReceipts.delete(directReceipts.keys().next().value!);
      return receipt;
    }
    // Let selection replacement release the previous subscription before the host may ask Revit.
    await Promise.resolve();
    const queryAsk = this.ask;
    const result = await retryWhileBusy(() => askSpace(queryAsk.request, signal), signal);
    if (result.kind !== "scene" || !result.answer) {
      // A named gap carries its own plain reason (a design's refusal names the edit ids).
      const reason = result.gap?.["reason"];
      throw Error(
        `No scene: ${typeof reason === "string" ? reason : JSON.stringify(result.gap ?? result.status)}`,
      );
    }
    return {
      id: result.answer.artifact.id,
      observationIds: result.provenance?.observationIds ?? null,
      basis: (result.provenance?.basis as DocumentBasisRef | undefined) ?? null,
      omissions: result.answer.omissions ?? [],
      selection: pictured(result.selection),
    };
  }
}

export type SourceRead = {
  meshes: SceneMeshes | null;
  metadata: Psc1Metadata | null;
  receipt: PictureRef | null;
  /** Why there are no meshes: the query or the artifact failed; null otherwise. */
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
