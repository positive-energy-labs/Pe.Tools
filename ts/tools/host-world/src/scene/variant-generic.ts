import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import { makeArchBox, makeArchCylinder } from "./geometry-kit";
import type { WorldLayout } from "./layout-contract";

interface VarNode {
  name: string;
  group: THREE.Group;
  mat: THREE.MeshStandardMaterial;
  pos: THREE.Vector3;
  valuePreview: string;
  changedHeat: number;
}

/**
 * Generic live-TLA+ 3D instrument for any arbitrary .tla specification
 * (WorkCommit, DocumentIdentity, ShellReadings, KernelComposition, etc.).
 * Arranges every TLA+ state variable as an architectural block around a central
 * invariant beacon, pulsing whenever a variable mutates or an invariant breaks.
 */
export function createGenericTlaLayout(snapshot: TlcSnapshot, palette: ThemePalette): WorldLayout {
  const root = new THREE.Group();
  const varNames = Object.keys(snapshot.state).sort();
  const nodes = new Map<string, VarNode>();
  const partAnchors = new Map<string, THREE.Vector3>();

  // Base disc
  const plinth = makeArchCylinder(8.8, 9.2, 0.28, 32, palette.desk, palette.edgeSoft);
  plinth.group.position.set(0, -0.14, 0);
  root.add(plinth.group);

  // Central invariant beacon
  const beacon = makeArchCylinder(1.25, 1.45, 2.2, 8, palette.host, palette.edge, {
    partId: "var:__beacon__",
  });
  beacon.group.position.set(0, 1.1, 0);
  root.add(beacon.group);
  partAnchors.set("var:__beacon__", new THREE.Vector3(0, 2.5, 0));

  const count = Math.max(1, varNames.length);
  const radius = Math.min(6.6, Math.max(3.8, count * 0.42));

  varNames.forEach((name, idx) => {
    const angle = (idx / count) * Math.PI * 2 - Math.PI / 2;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const partId = `var:${name}`;
    const box = makeArchBox(1.55, 1.0, 1.15, palette.slab, palette.edge, { partId });
    box.group.position.set(x, 0.5, z);
    box.group.rotation.y = -angle;
    root.add(box.group);

    // Subtle radial tie line to central beacon
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.2, 0),
      new THREE.Vector3(x, 0.2, z),
    ]);
    const line = new THREE.Line(
      lineGeo,
      new THREE.LineBasicMaterial({ color: palette.edgeSoft, transparent: true, opacity: 0.65 }),
    );
    root.add(line);

    const anchor = new THREE.Vector3(x, 1.35, z);
    partAnchors.set(partId, anchor);
    nodes.set(name, {
      name,
      group: box.group,
      mat: box.mat,
      pos: anchor,
      valuePreview: "",
      changedHeat: 0,
    });
  });

  let prevJson: Record<string, string> = {};
  let anyBroken = false;
  let modelLabel = snapshot.modelName;

  function summarize(v: unknown): string {
    if (v === null || v === undefined) return "null";
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
    if (Array.isArray(v)) return `[${v.length} items]`;
    if (typeof v === "object") {
      const keys = Object.keys(v as Record<string, unknown>);
      return `{${keys.slice(0, 3).join(", ")}${keys.length > 3 ? "…" : ""}}`;
    }
    return String(v);
  }

  const topologyKey = `generic:${snapshot.modelId}:${varNames.join(",")}`;

  return {
    id: `generic:${snapshot.modelId}`,
    topologyKey,
    root,
    presets: {
      iso: { pos: [0, 11.5, 13.5], target: [0, 0.8, 0] },
      top: { pos: [0, 19.5, 0.1], target: [0, 0, 0] },
      front: { pos: [0, 4.0, 16.0], target: [0, 1.0, 0] },
      revits: { pos: [9.0, 7.0, 9.0], target: [0, 0.8, 0] },
    },
    applyState(snap: TlcSnapshot, pal: ThemePalette) {
      modelLabel = snap.modelName;
      anyBroken = snap.invariants.some((i) => !i.ok) || snap.impliedActions.some((i) => !i.ok);
      beacon.mat.color.setHex(anyBroken ? pal.alarm : pal.host);

      const nextJson: Record<string, string> = {};
      for (const [k, node] of nodes.entries()) {
        const val = snap.state[k];
        const ser = JSON.stringify(val);
        nextJson[k] = ser;
        node.valuePreview = summarize(val);
        if (prevJson[k] !== undefined && prevJson[k] !== ser) {
          node.changedHeat = 1.0;
        }
      }
      prevJson = nextJson;
    },
    tick(
      motionTimeSec: number,
      wallTimeSec: number,
      dt: number,
      paused: boolean,
      pal: ThemePalette,
    ) {
      beacon.group.rotation.y = motionTimeSec * 0.25;
      const pulse = 0.5 + 0.5 * Math.sin(wallTimeSec * 6.5);
      if (anyBroken) {
        beacon.mat.emissive.setHex(pal.alarm);
        beacon.mat.emissiveIntensity = paused ? 0.5 : 0.25 + pulse * 0.5;
      } else {
        beacon.mat.emissive.setHex(0x000000);
        beacon.mat.emissiveIntensity = 0;
      }

      const baseCol = new THREE.Color(pal.slab);
      const hotCol = new THREE.Color(pal.caution);
      for (const node of nodes.values()) {
        node.changedHeat = Math.max(0, node.changedHeat - dt * 1.4);
        node.mat.color.copy(baseCol).lerp(hotCol, node.changedHeat);
        node.group.position.y = 0.5 + node.changedHeat * 0.35;
      }
    },
    getLabels(): PickableInfo[] {
      const out: PickableInfo[] = [
        {
          id: "var:__beacon__",
          kind: "host",
          label: modelLabel,
          sublabel: anyBroken ? "INVARIANT BROKEN" : "ALL INVARIANTS HOLD",
          worldPos: [0, 2.65, 0],
        },
      ];
      for (const node of nodes.values()) {
        out.push({
          id: `var:${node.name}`,
          kind: "var",
          label: node.name,
          sublabel: node.valuePreview,
          worldPos: [node.pos.x, node.pos.y + 0.15, node.pos.z],
        });
      }
      return out;
    },
    getPartPosition(partId: string) {
      return partAnchors.get(partId)?.clone() ?? null;
    },
    dispose() {
      root.traverse((o) => {
        if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
      });
    },
  };
}
