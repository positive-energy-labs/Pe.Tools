/** Picking reads the picture's own element-id buffer (`id-pass.ts`): what is drawn under the
 * pointer is what is picked. These are the pointer's two addresses into that picture. */
import * as THREE from "three";

const CLICK_PX = 5;
export const isClick = (down: { x: number; y: number }, up: { clientX: number; clientY: number }) =>
  Math.hypot(up.clientX - down.x, up.clientY - down.y) <= CLICK_PX;

type Pointer = { clientX: number; clientY: number };

/** The id-buffer pixel under the pointer (origin bottom-left); null off the canvas. */
export function pixelAt(canvas: HTMLCanvasElement, at: Pointer, width: number, height: number) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = Math.floor(((at.clientX - rect.left) / rect.width) * width);
  const y = height - 1 - Math.floor(((at.clientY - rect.top) / rect.height) * height);
  return x < 0 || y < 0 || x >= width || y >= height ? null : { x, y };
}

const caster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
/** The world ray through the pointer: only a click's hit point needs it. */
export function rayAt(canvas: HTMLCanvasElement, at: Pointer, camera: THREE.Camera) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  pointer.set(
    ((at.clientX - rect.left) / rect.width) * 2 - 1,
    1 - ((at.clientY - rect.top) / rect.height) * 2,
  );
  caster.setFromCamera(pointer, camera);
  return caster.ray;
}
