import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import { makeArchBox, makeArchCylinder, makeDocVisual, setFolioSheets } from "./geometry-kit";
import type { WorldLayout } from "./layout-contract";

const COMMIT = "kernel-tla/WorkCommit";
const LINEAGE = "kernel-tla/WorkLineage";
interface CommitState {
  store: Record<string, Record<string, string>>;
  pending: string[];
  revitKey: string;
  shell: string;
  lineage: string;
  landed: boolean;
  hop: string;
  failed: boolean;
  doc: { v: number; val: string; retired: boolean };
  undo: { open: boolean; back: number; backVal: string; after: number };
  row: { phase: string; consumed: number; val: string; native: string; retire: number };
  entries: number;
  body: "idle" | "running";
  revit: number;
  held: boolean;
  drain: boolean;
  retiring: boolean;
  crashes: number;
}

interface LineageState {
  status: Record<string, string>;
  marks: string[];
  moves: Record<string, number>;
  fails: number;
}

type Tone = Exclude<keyof ThemePalette, "dark">;
type Point = [number, number, number];
type StationLabel = PickableInfo & { tone: Tone; priority: number };

export function canRenderWorkCommitStation(snapshot: TlcSnapshot): boolean {
  return snapshot.modelId === COMMIT || snapshot.modelId === LINEAGE;
}

export function createWorkCommitStation(snapshot: TlcSnapshot, palette: ThemePalette): WorldLayout {
  const root = new THREE.Group();
  const labels = new Map<string, StationLabel>();
  const finishes: Array<(p: ThemePalette) => void> = [];
  const commit = snapshot.modelId === COMMIT;
  const seat = (group: THREE.Group, position: Point) => {
    group.position.set(...position);
    root.add(group);
  };
  const block = (size: Point, position: Point, tone: Tone, variable?: string) => {
    const part = makeArchBox(
      ...size,
      palette[tone],
      palette.edge,
      variable ? { partId: `var:${variable}` } : undefined,
    );
    seat(part.group, position);
    finishes.push((p) => {
      part.mat.color.setHex(p[tone]);
    });
    return part;
  };
  const label = (variable: string, title: string, worldPos: Point) => {
    const id = `var:${variable}`;
    const info: StationLabel = {
      id,
      kind: "var",
      label: title,
      worldPos,
      tone: "ink",
      priority: 5,
    };
    labels.set(id, info);
    return (description: string, tone: Tone = "ink") => {
      info.sublabel = description;
      info.tone = tone;
      info.priority = tone === "alarm" ? 0 : 5;
    };
  };
  const indicator = (variable: string, title: string, size: Point, position: Point) => {
    const part = block(size, position, "slabAlt", variable);
    const anchor: Point = [position[0], position[1] + size[1] / 2, position[2]];
    const describe = label(variable, title, anchor);
    return {
      ...part,
      anchor,
      show(p: ThemePalette, description: string, tone: Tone = "slabAlt") {
        part.mat.color.setHex(p[tone]);
        describe(description, tone === "slabAlt" ? "ink" : tone);
      },
    };
  };

  block([commit ? 20 : 13, 0.38, 9], [0, -0.19, 0], "desk");
  const bench = (x: number, width: number) => {
    block([width, 0.55, 7.9], [x, 0.275, 0], "slab");
    block([width, 0.85, 0.24], [x, 0.975, -3.83], "slabAlt");
  };

  let apply: (next: TlcSnapshot, p: ThemePalette) => void;
  let animate = (_dt: number) => {};
  if (commit) {
    const routes = Object.keys((snapshot.state as unknown as CommitState).store);
    const routePitch = 3.3 / Math.max(2, routes.length);
    const tabPitch = 2.12 / Math.max(2, routes.length);
    bench(-4.95, 9.4);
    bench(4.95, 9.4);

    const store = label("store", "Save As route trays", [-5, 0.98, -1.4]);
    const trays = routes.map((route, index) => {
      const z = -1.575 + (index - (routes.length - 1) / 2) * routePitch;
      block([5.8, 0.18, 0.86 * routePitch], [-5.9, 0.64, z], "recess", "store");
      const keys = Object.keys((snapshot.state as unknown as CommitState).store[route]);
      const pitch = 5.4 / Math.max(2, keys.length);
      const cells = keys.map((key, side) => {
        const x = -5.9 + (side - (keys.length - 1) / 2) * pitch;
        block([0.93 * pitch, 0.11, 0.7 * routePitch], [x, 0.78, z], "slabAlt", "store");
        const work = block(
          [0.79 * pitch, 0.36, 0.53 * routePitch],
          [x, 1.015, z],
          "caution",
          "store",
        );
        return { key, work };
      });
      return cells;
    });
    const ledger = indicator(
      "pending",
      "Durable move ledger",
      [2.3, 0.64, 2.45],
      [-1.85, 0.87, -1.58],
    );
    const ledgerTabs = routes.map((_, i) =>
      block(
        [0.79 * tabPitch, 0.12, 1.8],
        [-1.85 + (i - (routes.length - 1) / 2) * tabPitch, 1.25, -1.58],
        "caution",
        "pending",
      ),
    );
    const revitKey = indicator(
      "revitKey",
      "Revit document key",
      [2.15, 0.4, 1],
      [-8.02, 0.75, 0.92],
    );
    const shell = indicator("shell", "Published shell key", [2.15, 0.4, 1], [-5.51, 0.75, 0.92]);
    const gate = indicator(
      "lineage",
      "Save As phase gate",
      [2.65, 1.12, 0.52],
      [-2.55, 1.11, 0.92],
    );
    const landed = indicator("landed", "Landed move", [2.15, 0.18, 0.85], [-8.02, 0.64, 2.94]);
    const hop = indicator("hop", "Save As path", [2.15, 0.18, 0.85], [-5.51, 0.64, 2.94]);
    const failed = indicator(
      "failed",
      "Shell install failure",
      [2.65, 0.18, 0.85],
      [-2.55, 0.64, 2.94],
    );

    const folio = makeDocVisual(palette, "var:doc");
    seat(folio.group, [1.78, 0.55, -1.92]);
    folio.group.scale.setScalar(1.55);
    const doc = label("doc", "Editable Work folio", [1.78, 1.02, -1.92]);
    const undo = indicator("undo", "Undo timeline barrier", [0.26, 0.8, 2.08], [3.32, 0.95, -1.92]);
    const drum = makeArchCylinder(1, 1, 1.54, 24, palette.host, palette.edge, {
      partId: "var:row",
    });
    seat(drum.group, [5.08, 1.32, -1.44]);
    for (let i = 0; i < 12; i++) {
      const angle = (i * Math.PI) / 6;
      const rib = makeArchBox(0.12, 1.4, 0.17, palette.slabAlt, palette.edge, {
        partId: "var:row",
      });
      rib.group.position.set(Math.sin(angle), 0, Math.cos(angle));
      rib.group.rotation.y = angle;
      drum.group.add(rib.group);
      finishes.push((p) => {
        rib.mat.color.setHex(p.slabAlt);
      });
    }
    const row = label("row", "Action Journal row", [5.08, 2.1, -1.44]);
    const entries = indicator("entries", "Executor entries", [1.42, 0.2, 0.93], [5.08, 0.65, 0.35]);
    const railStart = 0.24;
    const railEnd = 1.54;
    for (const offset of [-0.48, 0.48]) {
      block(
        [0.11, 0.13, 2.36],
        [7.84 + offset, 0.615, (railStart + railEnd) / 2],
        "recess",
        "body",
      );
    }
    const body = indicator(
      "body",
      "Executor carriage",
      [1.28, 0.46, 0.87],
      [7.84, 0.91, railStart],
    );
    block([2.15, 0.32, 1.5], [7.84, 0.71, -2.04], "recess", "revit");
    const anvil = indicator("revit", "Revit write anvil", [1.68, 0.83, 0.9], [7.84, 1.2, -2.04]);
    const clamp = indicator("held", "Work lock clamp", [1.56, 0.33, 0.32], [1.78, 0.715, -0.46]);
    for (const x of [1.12, 2.44]) {
      block([0.24, 0.52, 0.46], [x, 0.81, -0.46], "recess", "held");
    }
    const drain = indicator("drain", "Recovery drain", [1.74, 0.25, 0.9], [1.62, 0.675, 2.91]);
    const retiring = indicator(
      "retiring",
      "Retirement in progress",
      [1.85, 0.25, 0.9],
      [4.02, 0.675, 2.91],
    );
    const crashes = indicator("crashes", "Process crashes", [1.74, 0.25, 0.9], [6.42, 0.675, 2.91]);
    let running = false;
    let primed = false;
    animate = (dt) => {
      body.group.position.z = THREE.MathUtils.damp(
        body.group.position.z,
        running ? railEnd : railStart,
        8,
        dt,
      );
      body.anchor[2] = body.group.position.z;
      if (running) drum.group.rotation.y += dt * 0.55;
    };

    apply = (next, p) => {
      const s = next.state as unknown as CommitState;
      const broken = (name: string) =>
        next.invariants.some((law) => law.name === name && !law.ok && !law.error);
      const split = broken("NoSplit");
      const ahead = broken("ShellFollowsStore");
      const locked = broken("WorkNotLocked");
      const storeReadout = routes
        .map(
          (route) =>
            `${route}: ${Object.entries(s.store[route])
              .map(([key, value]) => `${key} ${value}`)
              .join(", ")}`,
        )
        .join(" · ");
      store(split ? `NoSplit violated · ${storeReadout}` : storeReadout, split ? "alarm" : "ink");
      trays.forEach((cells, index) => {
        const route = routes[index]!;
        for (const { key, work } of cells) {
          const value = s.store[route][key];
          work.group.visible = value !== "none";
          work.mat.color.setHex(split && value === "w" ? p.alarm : p.caution);
        }
      });
      ledger.show(p, s.pending.length ? s.pending.join(", ") : "Empty");
      ledgerTabs.forEach((tab, index) => {
        tab.group.visible = s.pending.includes(routes[index]!);
      });
      revitKey.show(p, s.revitKey, "host");
      shell.show(
        p,
        ahead ? `${s.shell} · ShellFollowsStore violated` : s.shell,
        ahead ? "alarm" : "host",
      );
      const gateTone = new Map<string, Tone>([
        ["idle", "slabAlt"],
        ["applying", "pea"],
        ["committed", "done"],
        ["refused", "caution"],
      ]);
      gate.show(p, s.lineage, gateTone.get(s.lineage) ?? "slabAlt");
      landed.show(p, s.landed ? "Recorded" : "Clear", s.landed ? "done" : "slabAlt");
      hop.show(p, s.hop === "noop" ? "Round trip · noop" : s.hop);
      failed.show(p, s.failed ? "Install failed" : "Clear", s.failed ? "caution" : "slabAlt");

      setFolioSheets(folio, s.doc.v + 1);
      folio.coverMat.color.setHex(p.paper);
      folio.clipMat.color.setHex(s.doc.retired ? p.done : p.caution);
      folio.clipMat.emissive.setHex(s.doc.retired ? p.done : p.caution);
      folio.clipCapMat.color.copy(folio.clipMat.color);
      doc(
        `Version ${s.doc.v} · value ${s.doc.val} · ${s.doc.retired ? "retired" : "editable Work"}`,
        s.doc.retired ? "done" : "caution",
      );
      const blocked = s.undo.open && next.workBarrier === true && s.undo.after === s.row.consumed;
      undo.show(
        p,
        `${s.undo.open ? (blocked ? "Consumed edit protected" : "Open") : "Closed"} · ${s.undo.after} → ${s.undo.back} (${s.undo.backVal})`,
        blocked ? "caution" : "slabAlt",
      );
      drum.mat.color.setHex(s.row.phase === "retired" ? p.done : p.host);
      row(
        `${s.row.phase} · consumed v${s.row.consumed} · value ${s.row.val} · native ${s.row.native} · retire v${s.row.retire}`,
        s.row.phase === "retired" ? "done" : "host",
      );
      entries.show(
        p,
        s.entries > 1 ? `${s.entries} · NoReentry violated` : String(s.entries),
        s.entries > 1 ? "alarm" : "host",
      );
      running = s.body === "running";
      if (!primed) body.group.position.z = running ? railEnd : railStart;
      body.anchor[2] = body.group.position.z;
      primed = true;
      body.show(p, s.body, running ? "pea" : "slabAlt");
      anvil.show(
        p,
        s.revit > 1 ? `${s.revit} writes · NoRedispatch violated` : `${s.revit} writes`,
        s.revit > 1 ? "alarm" : s.row.native === "running" ? "pea" : "slabAlt",
      );
      clamp.show(
        p,
        locked ? "WorkNotLocked violated" : s.held ? "Work held" : "Released",
        s.held || locked ? "alarm" : "slabAlt",
      );
      drain.show(p, s.drain ? "Queued" : "Clear", s.drain ? "caution" : "slabAlt");
      retiring.show(
        p,
        s.retiring ? "Recording retirement" : "Clear",
        s.retiring ? "pea" : "slabAlt",
      );
      crashes.show(p, String(s.crashes), s.crashes > 0 ? "alarm" : "slabAlt");
    };
  } else {
    const events = Object.keys((snapshot.state as unknown as LineageState).status);
    const pitch = Math.min(7.3, 13 / events.length);
    const drawerPitch = Math.min(2.86, 6 / events.length);
    bench(0, 12.35);
    const same = indicator("same", "Save As key pairs", [4, 0.32, 0.95], [0, 0.71, -2.86]);
    const status = label("status", "Lineage event phases", [0, 1.12, -1.15]);
    const moves = label("moves", "Work moves per event", [0, 0.91, 0.4]);
    const tracks = events.map((_, i) => {
      const x = (i - (events.length - 1) / 2) * pitch;
      block([0.51 * pitch, 0.16, 3.1], [x, 0.63, -0.68], "recess", "status");
      return {
        phase: block([0.43 * pitch, 0.68, 0.94], [x, 1.05, -1.15], "slabAlt", "status"),
        count: block([0.22 * pitch, 0.22, 0.65], [x, 0.82, 0.4], "slabAlt", "moves"),
      };
    });
    const vault = indicator(
      "marks",
      "Durable landed-record vault",
      [6.15, 0.58, 1.7],
      [0, 0.84, 2.43],
    );
    const drawers = events.map((_, i) =>
      block(
        [0.86 * drawerPitch, 0.21, 1.08],
        [(i - (events.length - 1) / 2) * drawerPitch, 1.235, 2.43],
        "slabAlt",
        "marks",
      ),
    );
    const fails = indicator("fails", "Install retry counter", [1.7, 0.3, 0.9], [4.65, 0.7, 2.43]);
    apply = (next, p) => {
      const s = next.state as unknown as LineageState;
      const duplicate = events.some((event) => s.moves[event] > 1);
      const missing = events.some(
        (event) => s.status[event] === "installed" && s.moves[event] !== 1,
      );
      const phaseTone = new Map<string, Tone>([
        ["queued", "caution"],
        ["landed", "pea"],
        ["failed", "caution"],
        ["installed", "done"],
      ]);
      tracks.forEach((track, i) => {
        const event = events[i]!;
        track.phase.mat.color.setHex(p[phaseTone.get(s.status[event]) ?? "slabAlt"]);
        const count = s.moves[event];
        const broken = count > 1 || (s.status[event] === "installed" && count !== 1);
        track.count.mat.color.setHex(broken ? p.alarm : count > 0 ? p.pea : p.slabAlt);
        drawers[i]!.mat.color.setHex(s.marks.includes(event) ? p.done : p.recess);
      });
      same.show(
        p,
        Object.entries(next.lineagePairs ?? {})
          .map(([event, pair]) => `${event}: ${pair}`)
          .join(" · "),
      );
      status(events.map((e) => `${e} ${s.status[e]}`).join(" · "));
      const counts = events.map((e) => `${e} ${s.moves[e]}`).join(" · ");
      const violations = [duplicate ? "LandedOnce" : "", missing ? "InstalledMoved" : ""].filter(
        Boolean,
      );
      moves(
        violations.length ? `${counts} · ${violations.join(", ")} violated` : counts,
        violations.length ? "alarm" : "ink",
      );
      vault.show(p, s.marks.length ? `Landed records: ${s.marks.join(", ")}` : "Empty");
      fails.show(p, String(s.fails), s.fails > 0 ? "caution" : "slabAlt");
    };
  }

  const layout: WorldLayout = {
    id: commit ? "work-commit-station" : "work-lineage-station",
    topologyKey: `generic:${snapshot.modelId}:${Object.keys(snapshot.state).sort().join(",")}`,
    root,
    presets: {
      iso: { pos: commit ? [8, 16, 21] : [6, 13, 16], target: [0, 0.6, 0] },
      top: { pos: [0, commit ? 27 : 20, 0.01], target: [0, 0, 0] },
      front: { pos: [0, 6, commit ? 25 : 18], target: [0, 0.75, 0] },
      revits: commit
        ? { pos: [13.2, 8, 9], target: [6.8, 0.85, -0.8] }
        : { pos: [8, 8, 10], target: [0, 0.6, 0] },
    },
    applyState(next, p) {
      for (const finish of finishes) finish(p);
      apply(next, p);
      root.traverse((object) => {
        if (
          object instanceof THREE.LineSegments &&
          object.material instanceof THREE.LineBasicMaterial
        ) {
          object.material.color.setHex(p.edge);
        }
      });
    },
    tick(_motionTimeSec, _wallTimeSec, dt, paused) {
      if (!paused) animate(dt);
    },
    getLabels() {
      return [...labels.values()];
    },
    getPartPosition(partId) {
      const position = labels.get(partId)?.worldPos;
      return position ? new THREE.Vector3(...position) : null;
    },
    dispose() {
      const geometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return;
        geometries.add(object.geometry);
        for (const material of Array.isArray(object.material)
          ? object.material
          : [object.material]) {
          materials.add(material);
        }
      });
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((material) => material.dispose());
    },
  };
  layout.applyState(snapshot, palette);
  return layout;
}
