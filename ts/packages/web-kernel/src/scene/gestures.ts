import type { Gesture } from "@pe/ui/teach";
import type { PlaneViewport } from "./plane.ts";
import { clampZoom, zoomPlane } from "./plane.ts";

export type PointerIntent = "orbit" | "pan";

export function pointerIntent(e: {
  button: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): PointerIntent {
  if (e.button === 1 || e.button === 2) return "pan";
  return e.shiftKey || e.ctrlKey || e.metaKey ? "pan" : "orbit";
}

export type WheelIntent = "pinch" | "scroll" | "wheel";
export type WheelLike = {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey?: boolean;
  timeStamp?: number;
};

const NOTCH_PX = 40;
const BURST_MS = 150;

export function createWheelReader() {
  let last: { intent: WheelIntent; at: number } | null = null;
  return (e: WheelLike): WheelIntent => {
    const at = e.timeStamp ?? performance.now();
    if (e.ctrlKey || e.metaKey) return (last = { intent: "pinch", at }).intent;
    const burst = last && at >= last.at && at - last.at < BURST_MS ? last.intent : null;
    const alone =
      e.deltaMode !== 0
        ? "wheel"
        : (e.deltaX !== 0 && e.deltaY !== 0) ||
            !Number.isInteger(e.deltaX) ||
            !Number.isInteger(e.deltaY) ||
            Math.abs(e.deltaY) < NOTCH_PX
          ? "scroll"
          : "wheel";
    last = { intent: burst ?? alone, at };
    return last.intent;
  };
}

export const wheelPixels = (e: Pick<WheelLike, "deltaX" | "deltaY" | "deltaMode">) => {
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
  return { x: e.deltaX * k, y: e.deltaY * k };
};

const WHEEL_ZOOM = 0.0015;
const PINCH_ZOOM = 0.01;

export function wheelPlane(
  v: PlaneViewport,
  intent: WheelIntent,
  e: Pick<WheelLike, "deltaX" | "deltaY" | "deltaMode">,
  x: number,
  y: number,
): PlaneViewport {
  const d = wheelPixels(e);
  if (intent === "scroll") return { ...v, tx: v.tx - d.x, ty: v.ty - d.y };
  const k =
    clampZoom(v.scale * Math.exp(-d.y * (intent === "pinch" ? PINCH_ZOOM : WHEEL_ZOOM))) / v.scale;
  return zoomPlane(v, k, x, y);
}

const FRAME = { pointer: "double-click", label: "frame, or fit all" } as const;
const SELECT = { pointer: "click", label: "select" } as const;

export const ORBIT_GESTURES: readonly Gesture[] = [
  { pointer: "drag", label: "orbit" },
  { pointer: "drag", keys: ["Shift"], label: "pan the pivot" },
  { pointer: "right-drag", label: "pan the pivot" },
  { pointer: "wheel", label: "zoom to cursor" },
  { pointer: "pinch", label: "zoom (trackpad)" },
  { pointer: "scroll", label: "pan (trackpad)" },
  FRAME,
  SELECT,
];

export const gestureHelp = (gestures: readonly Gesture[]) =>
  gestures
    .map(
      (g) =>
        `${[...(g.keys ?? []), g.pointer[0]!.toUpperCase() + g.pointer.slice(1)].join("+")}: ${g.label}`,
    )
    .join(" · ");

export function captureGestures(
  host: HTMLElement,
  wheel = (event: WheelEvent) => event.preventDefault(),
) {
  const touchAction = host.style.touchAction;
  host.style.touchAction = "none";
  const prevent = (event: Event) => event.preventDefault();
  host.addEventListener("wheel", wheel, { passive: false });
  for (const name of ["gesturestart", "gesturechange"])
    host.addEventListener(name, prevent, { passive: false });
  return () => {
    host.style.touchAction = touchAction;
    host.removeEventListener("wheel", wheel);
    for (const name of ["gesturestart", "gesturechange"]) host.removeEventListener(name, prevent);
  };
}
