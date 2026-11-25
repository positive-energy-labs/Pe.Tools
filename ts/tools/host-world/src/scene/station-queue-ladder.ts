import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import { makeArchBox, makeArchCylinder, tagPickable } from "./geometry-kit";
import type { WorldLayout } from "./layout-contract";

type Point = PickableInfo["worldPos"];
type Tone = "host" | "caution" | "done" | "alarm";
type Ink = Tone | "slab" | "slabAlt" | "recess";
type Pin = PickableInfo & { tone?: Tone; priority: number };

const MODEL = "sdk/SdkQueueLadder";
const RESET_RUNGS = ["cancelling", "saving", "closing", "decide", "restarting", "starting"];
const WIRE = new Map([
  ["completed", "ok"],
  ["faulted", "failed"],
  ["cancelled_before_dispatch", "cancelled"],
  ["cancelled_cooperatively", "cancelled"],
  ["timed_out_queued", "timed-out"],
  ["timed_out", "timed-out"],
  ["abandoned", "abandoned"],
  ["refused_unresponsive", "refused"],
]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function itemIds(state: TlcSnapshot["state"]) {
  return record(state.gate) ? Object.keys(state.gate).sort() : [];
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "unknown";
}

function members(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

function list(value: string[]) {
  return value.join(", ") || "empty";
}

export function canRenderQueueLadderStation(snapshot: TlcSnapshot): boolean {
  return snapshot.modelId === MODEL;
}

export function queueLadderTopologyKey(snapshot: TlcSnapshot): string {
  return `queue-ladder:${snapshot.modelId}:${itemIds(snapshot.state).join(",")}`;
}

export function createQueueLadderStation(
  snapshot: TlcSnapshot,
  palette: ThemePalette,
): WorldLayout {
  const root = new THREE.Group();
  const pins: Pin[] = [];
  const positions = new Map<string, Point>();
  const ids = itemIds(snapshot.state);
  const depth = Math.max(11, ids.length * 2.35 + 1);
  const distance = Math.max(33, depth * 1.95);

  function place(group: THREE.Object3D, position: Point, id?: string) {
    group.position.set(...position);
    root.add(group);
    if (id && !positions.has(id)) positions.set(id, position);
  }

  function box(size: Point, position: Point, ink: Ink, id?: string) {
    const { group, mat } = makeArchBox(...size, palette[ink], palette.edge, { partId: id });
    place(group, position, id);
    return { group, mat };
  }

  function pin(id: string, label: string, worldPos: Point) {
    const item: Pin = { id, label, kind: "var", worldPos, priority: 5 };
    pins.push(item);
    positions.set(id, worldPos);
    return (reading: string, tone?: Tone) => {
      item.sublabel = reading;
      item.tone = tone;
      item.priority = tone === "alarm" ? 0 : 5;
    };
  }

  // The left bench follows the item domain. The core and reset ladder share its plinth.
  box([25, 0.3, depth + 0.8], [0, -0.15, 0], "slab");
  box([11.1, 0.28, depth], [-6.25, 0.14, 0], "slabAlt");
  box([4.6, 0.28, 7.6], [1.8, 0.14, 0], "slabAlt");
  box([7.35, 0.28, 10], [8.24, 0.14, 0], "slabAlt");
  const lanes = ids.map((id, index) => {
    const z = (index - (ids.length - 1) / 2) * 2.35;
    const part = (variable: string) => `var:${variable}/${id}`;
    box([10.5, 0.12, 1.6], [-6.25, 0.34, z], "recess");
    const gate = box([1.26, 0.75, 1.08], [-10.65, 0.78, z], "slab", part("gate"));
    const clock = makeArchCylinder(0.34, 0.45, 0.47, 24, palette.slab, palette.edge, {
      partId: part("armed"),
    });
    place(clock.group, [-9.4, 0.65, z], part("armed"));
    const cause = box([0.45, 0.23, 0.95], [-8.74, 0.53, z], "slab", part("cause"));
    const claim = box([0.76, 0.44, 1.08], [-7.92, 0.62, z], "slab", part("claim"));
    const out = box([1, 0.62, 1.08], [-6.84, 0.71, z], "slab", part("out"));
    const begun = box([0.79, 0.32, 0.96], [-5.26, 0.56, z], "slab", part("begun"));
    const response = box([0.79, 0.42, 0.96], [-4.34, 0.61, z], "slab", part("resp"));
    const terminal = box([0.79, 0.52, 0.96], [-3.42, 0.66, z], "slab", part("term"));
    const lateReturn = box([0.45, 0.25, 0.96], [-2.5, 0.53, z], "slab", part("lateRet"));
    const lateFile = box([0.54, 0.36, 0.96], [-1.94, 0.58, z], "slab", part("lateFile"));
    return {
      id,
      gate,
      clock,
      cause,
      claim,
      out,
      begun,
      response,
      terminal,
      lateReturn,
      lateFile,
      queuePin: pin(part("gate"), `${id} · queue gate`, [-10.65, 1.2, z]),
      settlePin: pin(part("out"), "Settlement", [-7.2, 1.1, z]),
      receiptPin: pin(part("term"), "OpReceipt", [-3.42, 1.1, z]),
      latePin: pin(part("lateFile"), ".late.json", [-1.94, 0.82, z]),
    };
  });

  const core = box([3.6, 0.9, 4.2], [1.8, 0.73, 0], "slab", "var:proc");
  const execBay = box([2.85, 0.36, 1.37], [1.8, 1.36, 1.05], "recess", "var:exec");
  const pillar = makeArchCylinder(0.63, 0.79, 1, 24, palette.host, palette.edge, {
    partId: "var:inc",
  });
  place(pillar.group, [1.8, 1.68, -0.84], "var:inc");
  const orphanTray = box([2.85, 0.35, 0.9], [1.8, 0.46, 2.85], "recess", "var:orphaned");
  const crashCounter = box([0.64, 0.48, 0.7], [3.34, 1.42, -1.58], "slabAlt", "var:crashes");
  const lockMat = new THREE.MeshBasicMaterial({ color: palette.caution });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1.57, 0.065, 10, 64), lockMat);
  ring.rotation.x = -Math.PI / 2;
  tagPickable(ring, "var:health");
  place(ring, [1.8, 1.23, -0.18], "var:health");
  const processPin = pin("var:proc", "Revit process", [1.8, 2.5, -1.35]);
  const execPin = pin("var:exec", "API thread", [1.8, 1.6, 1.05]);
  const orphanPin = pin("var:orphaned", "Orphaned receipts", [1.8, 0.7, 2.85]);

  const rungs = [...RESET_RUNGS, "done", "refused"].map((phase, index) => {
    const terminal = index >= RESET_RUNGS.length;
    const level = Math.min(index, RESET_RUNGS.length);
    const x = terminal ? (phase === "done" ? 7.5 : 9.45) : 8.45;
    const z = 3.62 - level * 1.16;
    const height = 0.34 + level * 0.27;
    const rung = box(
      [terminal ? 1.78 : 3.72, height, 0.93],
      [x, 0.28 + height / 2, z],
      "slab",
      "var:rs",
    );
    return { phase, rung, top: 0.28 + height, z };
  });
  const resetPin = pin("var:rs", "session reset", [8.45, 1.25, 3.7]);
  const doc = box([1.1, 0.58, 1.5], [6, 0.58, 0.65], "slab", "var:doc");
  const manifest = box([0.9, 0.18, 1.4], [6, 0.39, -1.17], "recess", "var:manifest");
  const docPin = pin("var:doc", "Document", [6, 1, 0.65]);
  const policy = box([0.22, 0.92, 1.45], [10.95, 0.76, 2.2], "slab", "var:policy");
  const queued = box([1.05, 0.42, 0.91], [10.95, 0.49, 0.5], "slab", "var:rsQueued");
  const running = box([1.05, 0.65, 0.91], [10.95, 0.6, -0.61], "slab", "var:rsRun");
  const cancelPin = pin("var:rsQueued", "Reset cancellation", [10.95, 1.15, 0.45]);
  const kill = box([1.2, 0.57, 1.12], [10.95, 0.57, -2.52], "slab", "var:killedWith");
  const killPin = pin("var:killedWith", "Reset kill", [10.95, 0.91, -2.52]);

  let clocks: THREE.MeshStandardMaterial[] = [];
  function applyState(snap: TlcSnapshot, p: ThemePalette) {
    const s = snap.state;
    const broken = new Set(
      [...snap.invariants, ...snap.impliedActions]
        .filter((verdict) => !verdict.ok && !verdict.error)
        .map((verdict) => verdict.name),
    );
    const executing = members(s.exec);
    const orphaned = members(s.orphaned);
    const resetQueued = members(s.rsQueued);
    const blocked = s.health === "blocked";
    const down = s.proc !== "up";
    const resetOrder = broken.has("ResetCancelsQueuedBeforeRunning");
    const resetAlarm = broken.has("ResetRespectsUnsavedKeep") || resetOrder;
    const apiAlarm = broken.has("SingleApiThread") || broken.has("BlockedBeforeAbandonedVisible");
    const paint = ({ mat }: { mat: THREE.MeshStandardMaterial }, ink: Ink) => {
      mat.color.setHex(p[ink]);
    };

    clocks = [];
    for (const lane of lanes) {
      const get = (variable: string) => {
        const values = s[variable];
        return record(values) ? values[lane.id] : undefined;
      };
      const gate = text(get("gate"));
      const cause = text(get("cause"));
      const claim = text(get("claim"));
      const outcome = text(get("out"));
      const begun = get("begun") === true;
      const response = text(get("resp"));
      const terminal = text(get("term"));
      const lateReturned = get("lateRet") === true;
      const lateWritten = get("lateFile") === true;
      const armed = get("armed") === true;
      const illicitStart =
        broken.has("EvictedNeverRuns") &&
        get("ran") === true &&
        (outcome === "cancelled_before_dispatch" || outcome === "timed_out_queued");
      const earlyAbandon =
        broken.has("BlockedBeforeAbandonedVisible") &&
        outcome === "abandoned" &&
        executing.includes(lane.id);
      const badAdmit = broken.has("NoEnqueueWhileBlocked") && get("admitHealth") === "blocked";
      const gateAlarm =
        illicitStart ||
        badAdmit ||
        (resetOrder && resetQueued.includes(lane.id) && gate === "queued");
      const receiptAlarm =
        broken.has("ReceiptMonotonicAndAtomic") &&
        ((terminal !== "none" &&
          (!begun || response !== terminal || terminal !== WIRE.get(outcome))) ||
          (lateWritten &&
            (claim !== "abandon" || (outcome !== "none" && outcome !== "abandoned"))));
      const gateTone = gateAlarm
        ? "alarm"
        : gate === "started"
          ? "host"
          : gate === "none"
            ? undefined
            : "caution";
      const settleTone =
        earlyAbandon || illicitStart
          ? "alarm"
          : outcome === "completed"
            ? "done"
            : outcome === "none"
              ? undefined
              : "caution";
      paint(lane.gate, gateTone ?? "slab");
      paint(lane.clock, armed ? "caution" : "slab");
      if (armed && executing.includes(lane.id)) clocks.push(lane.clock.mat);
      else lane.clock.mat.emissiveIntensity = 0;
      paint(lane.cause, cause === "none" ? "slab" : "caution");
      paint(
        lane.claim,
        earlyAbandon
          ? "alarm"
          : claim === "abandon"
            ? "caution"
            : claim === "delegate"
              ? "host"
              : "slab",
      );
      paint(lane.out, settleTone ?? "slab");
      paint(lane.begun, receiptAlarm ? "alarm" : begun ? "host" : "slab");
      paint(lane.response, receiptAlarm ? "alarm" : response === "none" ? "slab" : "host");
      paint(lane.terminal, receiptAlarm ? "alarm" : terminal === "none" ? "slab" : "done");
      paint(lane.lateReturn, lateReturned ? "caution" : "slab");
      paint(lane.lateFile, receiptAlarm && lateWritten ? "alarm" : lateWritten ? "done" : "slab");
      lane.queuePin(
        `${gate} · ${armed ? "armed" : "unarmed"} · ${cause}`,
        gateTone ?? (armed ? "caution" : undefined),
      );
      lane.settlePin(`${claim} → ${outcome}`, settleTone);
      lane.receiptPin(
        `${begun ? "started" : "none"} → ${response} → ${terminal}`,
        receiptAlarm ? "alarm" : terminal === "none" ? undefined : "done",
      );
      lane.latePin(
        lateWritten ? "written" : lateReturned ? "returned" : "none",
        receiptAlarm && lateWritten
          ? "alarm"
          : lateWritten
            ? "done"
            : lateReturned
              ? "caution"
              : undefined,
      );
    }

    const processTone = broken.size || down ? "alarm" : blocked ? "caution" : "host";
    paint(core, down ? "alarm" : "slab");
    paint(execBay, apiAlarm ? "alarm" : blocked ? "caution" : executing.length ? "host" : "recess");
    paint(orphanTray, orphaned.length ? "caution" : "recess");
    paint(crashCounter, typeof s.crashes === "number" && s.crashes > 0 ? "caution" : "slabAlt");
    paint(pillar, down ? "recess" : "host");
    const height = 0.52 + Math.min(5, typeof s.inc === "number" ? s.inc : 0) * 0.42;
    pillar.group.scale.y = height;
    pillar.group.position.y = 1.18 + height / 2;
    ring.visible = broken.size > 0 || down || blocked;
    lockMat.color.setHex(p[processTone]);
    processPin(
      `${text(s.proc)} · ${text(s.health)} · inc ${text(s.inc)} · crashes ${text(s.crashes)}`,
      processTone,
    );
    execPin(
      list(executing),
      apiAlarm ? "alarm" : blocked ? "caution" : executing.length ? "host" : undefined,
    );
    orphanPin(list(orphaned), orphaned.length ? "caution" : undefined);

    const resetPhase = text(s.rs);
    const resetTone = resetAlarm
      ? "alarm"
      : resetPhase === "refused"
        ? "caution"
        : resetPhase === "done"
          ? "done"
          : "host";
    for (const { phase, rung, top, z } of rungs) {
      const current = phase === resetPhase;
      paint(rung, current ? resetTone : "slab");
      if (current) resetPinPosition.set(8.45, top + 0.25, z);
    }
    if (!rungs.some(({ phase }) => phase === resetPhase)) resetPinPosition.set(8.45, 1.25, 3.7);
    resetAnchor[0] = resetPinPosition.x;
    resetAnchor[1] = resetPinPosition.y;
    resetAnchor[2] = resetPinPosition.z;
    resetPin(
      `${resetPhase} · ${s.policy === "none" ? "no policy" : `--unsaved ${text(s.policy)}`}`,
      resetPhase === "idle" ? undefined : resetTone,
    );
    paint(policy, s.policy === "discard" ? "caution" : s.policy === "keep" ? "host" : "slab");
    paint(doc, s.doc === "dirty" ? "caution" : s.doc === "clean" ? "host" : "slab");
    paint(manifest, s.manifest === true ? "host" : "recess");
    docPin(
      `${text(s.doc)} · manifest ${s.manifest === true ? "present" : "absent"}`,
      s.doc === "dirty" ? "caution" : undefined,
    );
    paint(queued, resetOrder ? "alarm" : members(s.rsLeft).length ? "caution" : "slab");
    paint(running, resetOrder ? "alarm" : s.rsRunSignalled === true ? "done" : "slab");
    cancelPin(
      `Q: ${list(resetQueued)} · run: ${s.rsRun === "NONE" ? "none" : text(s.rsRun)}`,
      resetOrder ? "alarm" : undefined,
    );
    const killed = record(s.killedWith) ? s.killedWith : {};
    paint(kill, resetAlarm ? "alarm" : killed.killed === true ? "caution" : "slab");
    killPin(
      killed.killed === true
        ? `${text(killed.policy)} · ${text(killed.doc)} · ${killed.verified === true ? "verified" : "unverified"}`
        : "No kill",
      resetAlarm ? "alarm" : killed.killed === true ? "caution" : undefined,
    );
  }

  const resetAnchor = positions.get("var:rs") ?? [8.45, 1.25, 3.7];
  const resetPinPosition = new THREE.Vector3(...resetAnchor);
  applyState(snapshot, palette);
  return {
    id: MODEL,
    topologyKey: queueLadderTopologyKey(snapshot),
    root,
    presets: {
      iso: { pos: [distance * 0.28, distance * 0.68, distance * 0.73], target: [0, 0.45, 0] },
      top: { pos: [0, distance, 0.01], target: [0, 0, 0] },
      front: { pos: [0, distance * 0.33, distance], target: [0, 0.55, 0] },
      revits: { pos: [8, 9, 13], target: [1.8, 0.8, 0] },
    },
    applyState,
    tick(time, _wallTime, _dt, _paused, p) {
      for (const mat of clocks) {
        mat.emissive.setHex(p.caution);
        mat.emissiveIntensity = 0.14 + Math.sin(time * 4) * 0.1;
      }
    },
    getLabels: () => pins,
    getPartPosition(id) {
      const position = positions.get(id);
      return position ? new THREE.Vector3(...position) : null;
    },
    dispose() {
      root.traverse((part) => {
        if (!(part instanceof THREE.Mesh || part instanceof THREE.LineSegments)) return;
        part.geometry.dispose();
        for (const material of [part.material].flat()) material.dispose();
      });
    },
  };
}
