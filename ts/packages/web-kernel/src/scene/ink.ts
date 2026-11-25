/**
 * Kit tokens as three colours, so the 3D picture is drawn in the page's own palette. Resolved
 * through the browser (light-dark, OKLCH, color-mix) to sRGB at the moment of the call.
 */
import * as THREE from "three";
import { tokenRef } from "@pe/kit/lib/token";

let sampler: CanvasRenderingContext2D | null = null;
const colours = new Map<string, THREE.Color>();

export function inkOf(
  role: string,
  within: Element = document.documentElement,
  backdrop?: string,
): THREE.Color {
  const probe = document.createElement("span");
  probe.style.color = tokenRef(role);
  if (backdrop) probe.style.backgroundColor = tokenRef(backdrop);
  within.append(probe);
  const style = getComputedStyle(probe);
  const css = style.color;
  const ground = backdrop ? style.backgroundColor : null;
  probe.remove();
  const key = ground ? `${css} over ${ground}` : css;
  const held = colours.get(key);
  if (held) return held.clone();
  if (!sampler) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    sampler = canvas.getContext("2d", { willReadFrequently: true })!;
  }
  const ctx = sampler;
  ctx.clearRect(0, 0, 1, 1);
  if (ground) {
    ctx.fillStyle = ground;
    ctx.fillRect(0, 0, 1, 1);
  }
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  const colour = new THREE.Color().setRGB(r! / 255, g! / 255, b! / 255, THREE.SRGBColorSpace);
  if (colours.size >= 128) colours.delete(colours.keys().next().value!);
  colours.set(key, colour);
  return colour.clone();
}
