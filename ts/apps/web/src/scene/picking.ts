/** Picking reads the picture's own element-id buffer (`id-pass.ts`): what is drawn under the
 * pointer is what is picked. */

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
