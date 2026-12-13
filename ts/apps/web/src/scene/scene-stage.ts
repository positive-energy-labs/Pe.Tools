import { viewportCodec } from "@pe/host-contracts/agent";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import type { ClipVolume, PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { useCallback, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { browserAddress } from "#/route/url";
import type { LiveOrbit } from "./live-orbit";
import { prepareScene } from "./preparation";
import type { SceneRenderer } from "./renderer";
import { samePlan, type ScenePlan } from "./scene-plan";

export type SceneRequest = { focus: ScenePlan; context: ScenePlan; appearance?: PaintOf };
type Display = { focus: SceneMeshes; plan: ScenePlan };
export type StageState =
  | { state: "empty"; display: null }
  | { state: "preparing"; display: Display | null; target: ScenePlan }
  | { state: "displayed"; display: Display }
  | { state: "failed"; display: Display | null; target: ScenePlan; error: string };

const EMPTY: StageState = { state: "empty", display: null };

function createStageStore(initial: StageState) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: StageState) => {
      if (Object.is(current, next)) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

const perfMark = (phase: string, instances: number) => {
  if (browserHasDocument() && browserAddress().searchParams.has("scenePerf"))
    performance.mark(`scene:${phase}`, { detail: { instances } });
};

function waitTwoFrames(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let frame = 0;
    const cancelled = () => {
      cancelAnimationFrame(frame);
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancelled, { once: true });
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        signal.removeEventListener("abort", cancelled);
        resolve();
      });
    });
  });
}

export type StageContext = {
  orbit: LiveOrbit;
  clipVolume?: ClipVolume | null;
  meshes: SceneMeshes | null;
  focusMeshes?: SceneMeshes | null;
};

/**
 * Cancellable async scene preparation and atomic replacement ownership for one WebGL viewport.
 */
export function useSceneStage(opts: {
  core: RefObject<SceneRenderer | null>;
  latest: RefObject<StageContext>;
  gesturing: RefObject<boolean>;
  viewBeforeRequest: RefObject<OrbitViewport | null>;
}) {
  const { core, latest, gesturing, viewBeforeRequest } = opts;
  const [stage] = useState(() => createStageStore(EMPTY));
  const stageState = useSyncExternalStore(stage.subscribe, stage.read, stage.read);

  // One async replacement owner per viewport.
  const stager = useRef({
    wanted: null as SceneRequest | null,
    job: null as { plan: ScenePlan; focus: SceneMeshes; abort: AbortController } | null,
    appearance: undefined as PaintOf | undefined,
  });

  const advance = useRef<() => void>(() => {});
  advance.current = () => {
    const s = stager.current;
    const renderer = core.current;
    const req = s.wanted;
    if (!renderer) return;
    const cancel = () => {
      const job = s.job;
      s.job = null;
      job?.abort.abort();
    };
    if (!req) {
      cancel();
      renderer.canvas.hidden = true;
      renderer.clear();
      stage.set(EMPTY);
      return;
    }
    renderer.canvas.hidden = false;
    const current = stage.read();
    const display = current.display;
    const focusChanged = display?.focus !== req.focus.meshes;
    const plan = focusChanged ? req.focus : req.context;
    if (display && samePlan(display.plan, plan)) {
      cancel();
      if (s.appearance !== req.appearance) {
        renderer.setAppearance(display.plan, req.appearance);
        s.appearance = req.appearance;
      }
      if (current.state !== "displayed") stage.set({ state: "displayed", display });
      return;
    }
    if (s.job && samePlan(s.job.plan, plan)) return;
    if (current.state === "failed" && samePlan(current.target, plan)) return;
    cancel();
    const job = { plan, focus: req.focus.meshes, abort: new AbortController() };
    s.job = job;
    stage.set({ state: "preparing", display, target: plan });
    const preserve = !focusChanged;
    void (async () => {
      const signal = job.abort.signal;
      let edit: Awaited<ReturnType<SceneRenderer["stage"]>> | undefined;
      try {
        if (preserve) await waitTwoFrames(signal);
        signal.throwIfAborted();
        perfMark("prepare-start", job.plan.meshes.instances.length);
        const prepared = await prepareScene(job.plan, signal);
        signal.throwIfAborted();
        perfMark("prepare-ready", job.plan.meshes.instances.length);
        edit = await renderer.stage(job.plan, prepared, signal, preserve);
        signal.throwIfAborted();
        edit.commit(s.wanted?.appearance);
        s.appearance = s.wanted?.appearance;
        s.job = null;
        stage.set({ state: "displayed", display: { focus: job.focus, plan: job.plan } });
        if (!preserve && !gesturing.current) {
          const pose = latest.current.orbit.read();
          if (
            pose &&
            viewportCodec.encode(pose) !==
              (viewBeforeRequest.current ? viewportCodec.encode(viewBeforeRequest.current) : null)
          )
            renderer.setViewport(pose);
          else latest.current.orbit.restore(renderer.viewport());
        }
        renderer.setClip(latest.current.clipVolume, latest.current.meshes?.bounds);
        advance.current();
      } catch (error) {
        if (s.job !== job || signal.aborted) return;
        s.job = null;
        stage.set({
          state: "failed",
          display: stage.read().display,
          target: job.plan,
          error: `Scene preparation failed: ${String(error)}`,
        });
      } finally {
        edit?.release();
      }
    })();
  };

  const setWanted = useCallback((request: SceneRequest | null) => {
    stager.current.wanted = request;
    advance.current();
  }, []);

  const runAdvance = useCallback(() => {
    advance.current();
  }, []);

  const isFocusLive = useCallback(
    () => stage.read().display?.focus === (latest.current.focusMeshes ?? latest.current.meshes),
    [stage, latest],
  );

  const reset = useCallback(() => {
    const s = stager.current;
    s.job?.abort.abort();
    s.job = null;
    s.wanted = null;
    stage.set(EMPTY);
  }, [stage]);

  return { stageState, setWanted, advance: runAdvance, isFocusLive, reset };
}
