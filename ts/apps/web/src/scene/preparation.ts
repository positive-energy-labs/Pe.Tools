import type { ScenePlan } from "./scene-plan";
import { prepareGeometry, type PreparationInput, type PreparedGeometry } from "./prepare-geometry";
import { sceneCache } from "./scene-cache";

/** The caller owns cancellation; this function owns only its worker's lifetime. */
export async function prepareScene(
  plan: ScenePlan,
  signal: AbortSignal,
): Promise<{ geometry: PreparedGeometry; release(): void }> {
  signal.throwIfAborted();
  const { meshes } = plan;
  const input: PreparationInput = {
    positions: meshes.positions,
    bounds: meshes.bounds,
    instances: meshes.instances,
    cuts: meshes.cuts,
    subjects: plan.roles.map((p) => p.tier === "subject"),
    angles: plan.angles,
  };
  const own = (geometry: PreparedGeometry) => {
    const lease = sceneCache.trackBuffers([
      geometry.positions.buffer,
      geometry.normals.buffer,
      geometry.continuation.buffer,
      geometry.field.data.buffer,
    ]);
    return { geometry, release: () => lease.release() };
  };
  if (!meshes.instances.length) return own(prepareGeometry(input));
  const key = sceneCache.preparedKey(meshes, JSON.stringify([input.subjects, input.angles]));
  const held = sceneCache.getPrepared(key);
  if (held) return own(held);
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./prepare.worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      reject(error);
      return;
    }
    const close = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      signal.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      close();
      reject(new DOMException("Scene preparation superseded", "AbortError"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    worker.onerror = (event) => {
      close();
      reject(Error(event.message));
    };
    worker.onmessage = ({ data }: MessageEvent<{ result?: PreparedGeometry; error?: string }>) => {
      close();
      if (data.result) {
        sceneCache.putPrepared(
          key,
          data.result,
          meshes.instances.some((i) => !i.focus),
        );
        resolve(own(data.result));
      } else {
        reject(Error(data.error ?? "Scene preparation returned no geometry"));
      }
    };
    // Structured clone owns the worker input. Never detach the artifact used by picking or another viewport.
    try {
      worker.postMessage(input);
    } catch (error) {
      close();
      reject(error);
    }
  });
}
