import { callHostRpc } from "#/host/client";
import { HostCallError } from "@pe/host-contracts/operation-types";
import { fetchSceneArtifact } from "./artifact";
import { decodeScene, SCENE_FORMAT, type Psc1Metadata } from "./psc1";
import { sceneCache } from "./scene-cache";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { DocumentKey } from "@pe/host-contracts/agent";
import type { sceneRequest } from "./host";

export type SceneSource =
  | { kind: "artifact"; id: string }
  | {
      kind: "capture";
      document: DocumentKey;
      revision: string | number;
      request: ReturnType<typeof sceneRequest>;
    };
type Decoded = { metadata: Psc1Metadata; positions: Float32Array; meshes: SceneMeshes };
export type SourceSnapshot =
  | { state: "pending" }
  | { state: "ready"; data: Decoded; notice?: string | null }
  | { state: "failed"; error: unknown };
const PENDING: SourceSnapshot = { state: "pending" };
/** A refused Revit queue (`BridgeBusy`, not dispatched) is transient: resend 1 s, doubling to 15 s,
 * while the reader remains subscribed. Any other refusal or failure is final. */
const BUSY_RETRY_FIRST_MS = 1_000;
const BUSY_RETRY_CEILING_MS = 15_000;
const isBridgeBusy = (error: unknown) =>
  error instanceof HostCallError && error.problem?.kind === "BridgeBusy";
const RECEIPTS_STORAGE_KEY = "pe.scene-receipts.v1";
const MAX_RECEIPTS = 64;
const SHA256_HEX = /^[a-f0-9]{64}$/;
type SceneReceipt = { id: string; notice: string | null };

function loadPersistedReceipts(): Map<string, SceneReceipt> {
  const loaded = new Map<string, SceneReceipt>();
  if (typeof sessionStorage === "undefined") return loaded;
  try {
    const raw = sessionStorage.getItem(RECEIPTS_STORAGE_KEY);
    if (!raw) return loaded;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return loaded;
    const tail = parsed.slice(-MAX_RECEIPTS);
    for (const entry of tail) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry as [unknown, unknown];
      if (typeof key !== "string" || !value || typeof value !== "object") continue;
      const { id, notice } = value as { id?: unknown; notice?: unknown };
      if (typeof id !== "string" || !SHA256_HEX.test(id)) continue;
      if (notice !== null && notice !== undefined && typeof notice !== "string") continue;
      loaded.set(key, { id, notice: notice ?? null });
    }
  } catch {
    // Unavailable storage or malformed entry: start with an empty receipt map.
  }
  return loaded;
}

function persistReceipts(entries: Map<string, SceneReceipt>) {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(
      RECEIPTS_STORAGE_KEY,
      JSON.stringify([...entries.entries()].slice(-MAX_RECEIPTS)),
    );
  } catch {
    // Quota exceeded or restricted storage: keep receipts in memory only.
  }
}

const receipts = loadPersistedReceipts();

function putReceipt(key: string, receipt: SceneReceipt) {
  receipts.delete(key);
  receipts.set(key, receipt);
  while (receipts.size > MAX_RECEIPTS) {
    const oldest = receipts.keys().next().value;
    if (oldest === undefined) break;
    receipts.delete(oldest);
  }
  persistReceipts(receipts);
}

function deleteReceipt(key: string) {
  if (!receipts.delete(key)) return;
  persistReceipts(receipts);
}

const sources = new Map<string, SceneData>();
const identity = (source: SceneSource) =>
  source.kind === "artifact"
    ? `artifact:${source.id}`
    : JSON.stringify([SCENE_FORMAT, source.document, source.revision, source.request]);

/** Freshness belongs to the exact source identity; there is no elapsed-time substitute for a revision.
 * Subscriptions lease immutable data. The last subscriber owns cancellation, including StrictMode reconnects. */
class SceneData {
  private listeners = new Set<() => void>();
  private current: SourceSnapshot = PENDING;
  private owned: { abort: AbortController; release: () => void } | null = null;
  constructor(
    private readonly source: SceneSource,
    private readonly key: string,
  ) {}
  private artifactId() {
    return this.source.kind === "artifact" ? this.source.id : receipts.get(this.key)?.id;
  }
  read = (): SourceSnapshot => {
    if (!this.owned) {
      const id = this.artifactId(),
        data = id ? sceneCache.getDecoded<Decoded>(id) : undefined;
      if (data && (this.current.state !== "ready" || this.current.data !== data))
        this.current = { state: "ready", data, notice: receipts.get(this.key)?.notice };
      if (!data) this.current = PENDING;
    }
    return this.current;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.owned) this.start();
    return () => {
      this.listeners.delete(listener);
      queueMicrotask(() => {
        if (this.listeners.size) return;
        this.owned?.abort.abort();
        this.owned?.release();
        this.owned = null;
        this.current = PENDING;
        // Inactive addresses hold neither buffers nor request descriptors indefinitely.
        if (sources.get(this.key) === this) sources.delete(this.key);
      });
    };
  };
  private publish(snapshot: SourceSnapshot) {
    if (
      snapshot.state === "ready" &&
      this.current.state === "ready" &&
      snapshot.data === this.current.data &&
      (snapshot.notice ?? null) === (this.current.notice ?? null)
    )
      return;
    if (snapshot.state === "pending" && this.current.state === "pending") return;
    this.current = snapshot;
    for (const listener of this.listeners) listener();
  }
  private start() {
    const abort = new AbortController();
    const owned = { abort, release: () => {} };
    this.owned = owned;
    const publish = (snapshot: SourceSnapshot) => {
      if (!abort.signal.aborted && this.owned === owned) this.publish(snapshot);
    };
    if (this.source.kind === "capture") {
      const source = this.source;
      const startCapture = () => {
        // An explicit read belongs to its subscribers, not a clock. Leaving releases the wait.
        // /call disconnect releases this joiner; the host sends op.cancel when the last leaves.
        let retry: ReturnType<typeof setTimeout> | undefined;
        owned.release = () => clearTimeout(retry);
        const send = (delay: number) => {
          if (abort.signal.aborted || !this.listeners.size) return;
          void callHostRpc("revit.detail.space-scene", source.request, {
            documentKey: source.document,
            signal: abort.signal,
          })
            .then(({ id }) => {
              abort.signal.throwIfAborted();
              putReceipt(this.key, { id, notice: null });
              follow(id, null, false);
            })
            .catch((error: unknown) => {
              if (abort.signal.aborted) return;
              if (isBridgeBusy(error)) {
                retry = setTimeout(() => send(Math.min(BUSY_RETRY_CEILING_MS, delay * 2)), delay);
                return;
              }
              publish({
                state: "failed",
                error,
              });
            });
        };
        // Let selection replacement release the previous subscription before native dispatch.
        queueMicrotask(() => send(BUSY_RETRY_FIRST_MS));
      };
      const follow = (id: string, notice: string | null | undefined, fromCache: boolean) => {
        abort.signal.throwIfAborted();
        const artifact = sceneData({ kind: "artifact", id });
        let unsub: (() => void) | undefined;
        let released = false;
        let fallbackTriggered = false;
        const releaseArtifact = () => {
          if (released) return;
          released = true;
          unsub?.();
        };
        owned.release = releaseArtifact;
        let notified = false;
        const update = () => {
          notified = true;
          const snapshot = artifact.read();
          if (snapshot.state === "failed" && fromCache && !fallbackTriggered) {
            // Persisted receipt pointed to an evicted or unreadable artifact; drop and recapture.
            fallbackTriggered = true;
            deleteReceipt(this.key);
            releaseArtifact();
            publish(PENDING);
            startCapture();
            return;
          }
          publish(snapshot.state === "ready" ? { ...snapshot, notice } : snapshot);
        };
        unsub = artifact.subscribe(update);
        if (released) unsub();
        else if (!notified) update();
      };
      const cached = receipts.get(this.key);
      if (cached) {
        follow(cached.id, cached.notice, true);
        return;
      }
      startCapture();
      return;
    }
    const id = this.source.id;
    const resident = sceneCache.getDecoded<Decoded>(id);
    if (resident) {
      publish({ state: "ready", data: resident });
      return;
    }
    void fetchSceneArtifact(id, abort.signal)
      .then((buffer) => {
        abort.signal.throwIfAborted();
        const { metadata, meshes } = decodeScene(buffer);
        const data = { metadata, positions: meshes.positions, meshes };
        sceneCache.putDecoded(id, data);
        publish({ state: "ready", data });
      })
      .catch((error: unknown) => {
        publish({
          state: "failed",
          error,
        });
      });
  }
}
export function sceneData(source: SceneSource) {
  const key = identity(source);
  let data = sources.get(key);
  if (!data) sources.set(key, (data = new SceneData(source, key)));
  return data;
}
