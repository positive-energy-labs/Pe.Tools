import {
  projectThrough,
  rayThrough,
  type Project,
  type Ray,
  type Size,
} from "@pe/web-kernel/scene/projection";
import type * as THREE from "three";
import { CameraStamp, mark, timing } from "./utils";

export type FrameHandler = (project: Project, size: Size, ray: Ray) => void;

export function createFrameLoop(opts: {
  mount: HTMLElement;
  renderer: THREE.WebGLRenderer;
  canvas: HTMLCanvasElement;
  getActiveCamera: () => THREE.Camera;
  getStats: () => { instances: number; focus: number };
  onMeasure: (size: Size) => void;
  onTick: (startedMs: number, size: Size) => boolean;
}) {
  const { mount, renderer, canvas, getActiveCamera, getStats, onMeasure, onTick } = opts;
  const measuring = timing();
  let frame = 0;
  let sizePending = false;
  let size: Size = { width: 1, height: 1 };
  /** Told after a frame whose camera or size moved, so DOM over the canvas follows it. */
  let onFrame: FrameHandler | null = null;
  const frameStamp = new CameraStamp();
  const stills: ((png: Blob | null) => void)[] = [];

  const tell = () => {
    if (!onFrame) return;
    const shown = getActiveCamera();
    if (!frameStamp.changed(shown, size.width, size.height)) return;
    onFrame(projectThrough(shown, size), size, rayThrough(shown, size));
  };

  const fence = (started: number) => {
    const info = renderer.info;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const membership = getStats();
    mark("submitted", {
      ...membership,
      cpuMs: performance.now() - started,
      calls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
    });
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const complete = () => {
      if (!sync || gl.isContextLost()) return;
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return void requestAnimationFrame(complete);
      gl.deleteSync(sync);
      mark(status === gl.WAIT_FAILED ? "gpu-failed" : "gpu-complete", { status, ...membership });
    };
    requestAnimationFrame(complete);
  };

  const measure = () => {
    sizePending = false;
    if (mount.clientWidth === 0 || mount.clientHeight === 0) return;
    const next = { width: mount.clientWidth, height: mount.clientHeight };
    if (next.width === size.width && next.height === size.height) return;
    size = next;
    renderer.setSize(size.width, size.height, false);
    onMeasure(size);
  };

  // OrbitControls fires per pointer move; coalesce those and every prop change into one frame.
  const render = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      // A pane drag scales the retained picture; observers and animation resume at release.
      if (mount.closest("[data-pane-resizing]")) return render();
      if (sizePending) measure();
      const started = performance.now();
      if (measuring) {
        renderer.info.autoReset = false;
        renderer.info.reset();
      }
      const keepGoing = onTick(started, size);
      // The drawing buffer is this frame's only until the task ends: toBlob copies it now.
      for (const done of stills.splice(0)) canvas.toBlob(done, "image/png");
      if (measuring) fence(started);
      tell();
      if (keepGoing) render();
    });
  };

  // Resize clears WebGL: measure and draw in the same frame, never in ResizeObserver delivery.
  const resize = () => {
    sizePending = true;
    render();
  };
  const observer = new ResizeObserver(resize);

  return {
    size: () => size,
    render,
    start() {
      observer.observe(mount);
      resize();
    },
    /** The next drawn frame as a PNG: the WebGL picture only, without DOM drawn over it. */
    still: () =>
      new Promise<Blob>((resolve, reject) => {
        stills.push((png) => (png ? resolve(png) : reject(Error("Picture export failed"))));
        render();
      }),
    setOnFrame: (next: FrameHandler | null) => {
      onFrame = next;
      frameStamp.invalidate();
      render();
    },
    reportFrame: () => {
      frameStamp.invalidate();
      tell();
    },
    dispose() {
      onFrame = null;
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}
