import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { HostWorldState, PickableInfo, TlcSnapshot } from "../types";

export interface CameraPreset {
  pos: [number, number, number];
  target: [number, number, number];
}

export interface WorldLayout {
  readonly id: string;
  readonly topologyKey: string;
  readonly root: THREE.Group;
  readonly presets: Record<"iso" | "top" | "front" | "revits", CameraPreset>;
  applyState(snapshot: TlcSnapshot, palette: ThemePalette): void;
  tick(
    motionTimeSec: number,
    wallTimeSec: number,
    dt: number,
    paused: boolean,
    palette: ThemePalette,
  ): void;
  getLabels(): PickableInfo[];
  getPartPosition(partId: string): THREE.Vector3 | null;
  dispose(): void;
}

export function isHostWorldState(
  state: Record<string, unknown>,
): state is Record<string, unknown> & HostWorldState {
  return (
    typeof state.hostPhase === "string" &&
    typeof state.actors === "object" &&
    state.actors !== null &&
    typeof state.revitPhase === "object" &&
    state.revitPhase !== null &&
    typeof state.docs === "object" &&
    state.docs !== null &&
    typeof state.ops === "object" &&
    state.ops !== null
  );
}

export function hostWorldTopologyKey(s: HostWorldState): string {
  const a = Object.keys(s.actors).sort().join(",");
  const r = Object.keys(s.revitPhase).sort().join(",");
  const d = Object.keys(s.docs).sort().join(",");
  const j = Object.keys(s.offThread).sort().join(",");
  const o = Object.keys(s.ops).sort().join(",");
  const c = Object.keys(s.consumers ?? {})
    .sort()
    .join(",");
  return `sw:${a}|${r}|${d}|${j}|${o}|${c}`;
}

export function isRevitDamaged(phase: string): boolean {
  return phase === "modal" || phase === "hung" || phase === "crashed";
}
