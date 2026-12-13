import type { ScenePlan } from "./scene-plan";
import { prepareGeometry, type PreparationInput, type PreparedGeometry } from "./prepare-geometry";
import { sceneCache } from "./scene-cache";

type QueuedJob = {
  key: string;
  input: PreparationInput;
  optional: boolean;
  signal: AbortSignal;
  resolve: (result: PreparedGeometry) => void;
  reject: (reason: unknown) => void;
  onAbort: () => void;
};

let sharedWorker: Worker | null = null;
let activeJob: QueuedJob | null = null;
const pendingJobs: QueuedJob[] = [];

function resetWorker() {
  if (!sharedWorker) return;
  sharedWorker.onmessage = null;
  sharedWorker.onerror = null;
  sharedWorker.onmessageerror = null;
  sharedWorker.terminate();
  sharedWorker = null;
}

/** Lossless run-length key for subject membership (narrower than full GPU structural roles). */
function subjectsKey(subjects: readonly boolean[]): string {
  if (!subjects.length) return "";
  let out = "";
  let runValue = subjects[0]!;
  let runLength = 1;
  for (let i = 1; i < subjects.length; i++) {
    const value = subjects[i]!;
    if (value === runValue) {
      runLength++;
    } else {
      out += `${runValue ? "1" : "0"}x${runLength},`;
      runValue = value;
      runLength = 1;
    }
  }
  return `${out}${runValue ? "1" : "0"}x${runLength}`;
}

function ensureWorker(): Worker {
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./prepare.worker.ts", import.meta.url), {
      type: "module",
    });
  }
  return sharedWorker;
}

function pump() {
  while (!activeJob && pendingJobs.length > 0) {
    const job = pendingJobs.shift()!;
    if (job.signal.aborted) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.reject(new DOMException("Scene preparation superseded", "AbortError"));
      continue;
    }
    const held = sceneCache.getPrepared(job.key);
    if (held) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.resolve(held);
      continue;
    }
    let worker: Worker;
    try {
      worker = ensureWorker();
    } catch (error) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.reject(error);
      continue;
    }
    activeJob = job;
    const failWorker = (message: string) => {
      if (sharedWorker !== worker) return;
      const current = activeJob;
      activeJob = null;
      resetWorker();
      if (current) {
        current.signal.removeEventListener("abort", current.onAbort);
        current.reject(Error(message));
      }
      pump();
    };
    worker.onerror = (event) => failWorker(event.message || "Scene preparation worker failed");
    worker.onmessageerror = () => failWorker("Scene preparation worker message failed");
    worker.onmessage = ({ data }: MessageEvent<{ result?: PreparedGeometry; error?: string }>) => {
      if (sharedWorker !== worker) return;
      const current = activeJob;
      activeJob = null;
      if (current) {
        current.signal.removeEventListener("abort", current.onAbort);
        if (current.signal.aborted) {
          current.reject(new DOMException("Scene preparation superseded", "AbortError"));
        } else if (data.result) {
          sceneCache.putPrepared(current.key, data.result, current.optional);
          current.resolve(data.result);
        } else {
          current.reject(Error(data.error ?? "Scene preparation returned no geometry"));
        }
      }
      pump();
    };
    // Slice ONLY the needed vertex bytes into a tight buffer and transfer it, so the cached
    // decoded Float32Array (and its PSC1 backing buffer) stays intact for picking & other viewports.
    try {
      const positions = job.input.positions.slice();
      const payload: PreparationInput = { ...job.input, positions };
      worker.postMessage(payload, [positions.buffer]);
    } catch (error) {
      activeJob = null;
      resetWorker();
      job.signal.removeEventListener("abort", job.onAbort);
      job.reject(error);
      continue;
    }
  }
}

/** The caller owns cancellation; this module keeps one persistent reusable worker. */
export async function prepareScene(
  plan: ScenePlan,
  signal: AbortSignal,
): Promise<PreparedGeometry> {
  signal.throwIfAborted();
  const { meshes } = plan;
  const input: PreparationInput = {
    positions: meshes.positions,
    bounds: meshes.bounds,
    instances: meshes.instances,
    cuts: meshes.cuts,
    subjects: plan.roles.map((p) => p.tier === "subject"),
  };
  if (!meshes.instances.length) return prepareGeometry(input);
  const key = sceneCache.preparedKey(meshes, subjectsKey(input.subjects));
  const held = sceneCache.getPrepared(key);
  if (held) return held;
  const optional = meshes.instances.some((i) => !i.focus);
  return new Promise((resolve, reject) => {
    const job: QueuedJob = {
      key,
      input,
      optional,
      signal,
      resolve,
      reject,
      onAbort: () => {
        const abortError = new DOMException("Scene preparation superseded", "AbortError");
        if (activeJob === job) {
          activeJob = null;
          resetWorker();
          job.reject(abortError);
          pump();
          return;
        }
        const index = pendingJobs.indexOf(job);
        if (index !== -1) {
          pendingJobs.splice(index, 1);
          job.reject(abortError);
        }
      },
    };
    signal.addEventListener("abort", job.onAbort, { once: true });
    pendingJobs.push(job);
    pump();
  });
}
