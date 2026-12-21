import * as THREE from "three";
import type { Kinds } from "./types.ts";

const entry = (kinds: Kinds, kind: string | undefined) =>
  (kind === undefined ? undefined : kinds[kind]) ?? kinds.unknown;

export function kindHue(kinds: Kinds, kind: string | undefined): THREE.Color | undefined {
  const e = entry(kinds, kind);
  return e === undefined ? undefined : new THREE.Color(typeof e === "string" ? e : e.hue);
}

export function kindL(kinds: Kinds, kind: string | undefined): number | undefined {
  const e = entry(kinds, kind);
  return typeof e === "object" ? e.l : undefined;
}
