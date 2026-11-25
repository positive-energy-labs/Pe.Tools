import * as THREE from "three";
import type { ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import { makeArchBox, makeTrack, tagPickable, tickTrack } from "./geometry-kit";
import type { WorldLayout } from "./layout-contract";

const MODEL = "kernel-tla/ShellReadings";
type Basis = { inc: number; epoch: number; rev: number };
type Vector = Record<string, Basis>;
type Cut = Record<string, { basis: Basis; vector: Vector; value: unknown }>;
interface ShellState {
  journal: Array<{ bases: Vector }>;
  frames: Cut;
  browser: { queue: Array<{ sequence: number }>; sync: string; shown: Cut; sequence: number };
  act: { phase: string; kind?: string; reads?: Partial<Vector>; fence?: { openId: number } };
  nativeOpen: number;
  applying: boolean;
}

type Part = keyof ShellState;
type Point = [number, number, number];
type Tone = Exclude<keyof ThemePalette, "dark">;
type StationLabel = PickableInfo & { tone: Tone; priority: number };

function compareBasis(a: Basis, b: Basis): number {
  return a.inc - b.inc || a.epoch - b.epoch || a.rev - b.rev;
}

function frameClosed(cut: Cut, domain: string): boolean {
  const { basis, vector } = cut[domain];
  return (
    compareBasis(basis, vector[domain]) === 0 &&
    Object.keys(cut).every((key) => compareBasis(vector[key], cut[key].basis) <= 0)
  );
}

function basisText({ inc, epoch, rev }: Basis): string {
  return `${inc}.${epoch}.${rev}`;
}

export function canRenderShellReadingsStation(snapshot: TlcSnapshot): boolean {
  return snapshot.modelId === MODEL;
}

export function createShellReadingsStation(
  snapshot: TlcSnapshot,
  palette: ThemePalette,
): WorldLayout {
  const domains = Object.keys((snapshot.state as unknown as ShellState).frames);
  const capacity = snapshot.shellQueueCapacity ?? 0;
  const root = new THREE.Group();
  const labels = new Map<string, StationLabel>();
  const blocks: Array<ReturnType<typeof makeArchBox> & { tone: Tone }> = [];

  const box = (size: Point, pos: Point, tone: Tone, part?: Part) => {
    const item = {
      ...makeArchBox(
        ...size,
        palette[tone],
        palette.edge,
        part ? { partId: `var:${part}` } : undefined,
      ),
      tone,
    };
    item.group.position.set(...pos);
    root.add(item.group);
    blocks.push(item);
    return item;
  };

  const label = (part: Part, title: string, worldPos: Point) => {
    const id = `var:${part}`;
    const info: StationLabel = {
      id,
      kind: "var",
      label: title,
      worldPos,
      tone: "ink",
      priority: 5,
    };
    labels.set(id, info);
    return (sublabel: string, tone: Tone = "ink") => {
      info.sublabel = sublabel;
      info.tone = tone;
      info.priority = tone === "alarm" ? 0 : 5;
    };
  };

  const plate = (part: Part, pos: Point, width: number) => {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext("2d")!;
    const map = new THREE.CanvasTexture(canvas);
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, width / 4),
      new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false }),
    );
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(...pos);
    tagPickable(mesh, `var:${part}`);
    root.add(mesh);
    return (text: string, ink: number) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = '600 66px "IBM Plex Mono", monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = new THREE.Color(ink).getStyle();
      ctx.fillText(text, 256, 64, 490);
      map.needsUpdate = true;
    };
  };

  box([20, 0.38, 9], [0, -0.19, 0], "desk");
  box([4.05, 0.42, 6.8], [-7.7, 0.21, -0.7], "slab", "journal");
  box([9.2, 0.42, 6.8], [-0.9, 0.21, -0.7], "slab", "frames");
  box([5.25, 0.42, 6.8], [6.65, 0.21, -0.7], "slab", "browser");

  const journalLabel = label("journal", "Host commit journal", [-7.7, 1.7, -2.25]);
  const sheets: Array<ReturnType<typeof box>> = [];
  box([2.9, 0.35, 0.95], [-7.7, 0.6, -0.2], "slabAlt", "nativeOpen");
  const counterReadout = plate("nativeOpen", [-7.7, 0.79, -0.2], 2.65);
  const counterLabel = label("nativeOpen", "Revit open counter", [-7.7, 0.8, -0.2]);
  const gate = box([2.9, 0.26, 0.3], [-7.7, 0.56, 1.85], "recess", "applying");
  const gateLabel = label("applying", "Save As lock", [-7.7, 1.05, 1.85]);

  const framesLabel = label("frames", "Closed cut bus", [-0.9, 1.65, -2.8]);
  const pitch = Math.min(1.76, 9 / domains.length);
  const bays = domains.map((domain, index) => {
    const x = -0.9 + (index - (domains.length - 1) / 2) * pitch;
    for (const side of [-0.41 * pitch, 0.41 * pitch]) {
      box([0.14, 0.92, 3.6], [x + side, 0.88, -1.45], "slabAlt", "frames");
    }
    box([0.9 * pitch, 0.14, 0.35], [x, 1.4, -3.08], "slabAlt", "frames");
    const stamp = box([0.7 * pitch, 0.13, 2.8], [x, 0.5, -1.45], "host", "frames");
    const name = plate("frames", [x, 0.44, 0.95], 0.92 * pitch);
    const readout = plate("frames", [x, 0.58, -1.45], 0.66 * pitch);
    return { domain, stamp, name, readout };
  });

  const browserLabel = label("browser", "Browser subscriber and FIFO queue", [6.65, 1.85, -2.95]);
  const beacon = box([4.2, 0.38, 0.48], [6.65, 0.63, -3.5], "slabAlt", "browser");
  const paintedPitch = Math.min(0.88, 4.4 / domains.length);
  const painted = domains.map((domain, index) => {
    const x = 6.65 + (index - (domains.length - 1) / 2) * paintedPitch;
    const frame = box([0.94 * paintedPitch, 0.25, 1.06], [x, 0.56, -2.25], "slabAlt", "browser");
    return { domain, frame, readout: plate("browser", [x, 0.7, -2.25], 0.89 * paintedPitch) };
  });
  const queuePitch = Math.min(1.12, 2.24 / capacity);
  const stalls = Array.from({ length: capacity }, (_, index) => {
    const z = 0.85 - index * queuePitch;
    box([3.65, 0.12, 0.85 * queuePitch], [6.65, 0.48, z], "recess", "browser");
    const delta = box([3.15, 0.25, 0.59 * queuePitch], [6.65, 0.67, z], "caution", "browser");
    const readout = plate("browser", [6.65, 0.81, z], 2.25);
    return { delta, readout };
  });
  const delivery = makeTrack(
    [
      [8.8, 0.57, 1.3],
      [8.8, 0.57, -0.45],
      [8.8, 0.57, -2.25],
    ].map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    palette.edgeSoft,
    palette.pea,
    { partId: "var:browser", beadCount: 3 },
  );
  root.add(delivery.group);

  for (const z of [3.05, 3.95]) box([16.8, 0.1, 0.11], [0, 0.16, z], "edgeSoft", "act");
  const carriage = box([1.55, 0.42, 0.83], [0, 0.38, 3.5], "slabAlt", "act");
  const actLabel = label("act", "Fenced act carriage", [0, 0.66, 3.5]);
  let motionTime = 0;

  const layout: WorldLayout = {
    id: "shell-readings-station",
    topologyKey: `generic:${MODEL}:${Object.keys(snapshot.state).sort().join(",")}`,
    root,
    presets: {
      iso: { pos: [11, 16, 23], target: [0, 0.6, 0] },
      top: { pos: [0, 28, 0.01], target: [0, 0, 0] },
      front: { pos: [0, 6, 26], target: [0, 0.75, 0] },
      revits: { pos: [-12.5, 7, 11], target: [-6.4, 0.75, 0.35] },
    },
    applyState(next, p) {
      const { journal, frames, browser, act, nativeOpen, applying } =
        next.state as unknown as ShellState;
      while (sheets.length < journal.length) {
        const index = sheets.length;
        sheets.push(
          box([3.15, 0.18, 2.05], [-7.7, 0.52 + index * 0.23, -2.55], "paper", "journal"),
        );
      }
      sheets.forEach((sheet, index) => {
        sheet.group.visible = index < journal.length;
        sheet.tone = index === journal.length - 1 ? "host" : "paper";
      });
      journalLabel(`${journal.length} snapshot${journal.length === 1 ? "" : "s"}`);
      counterReadout(String(nativeOpen), p.ink);
      counterLabel(`Live open ID ${nativeOpen}`);
      gate.tone = applying ? "caution" : "recess";
      gate.group.scale.y = applying ? 4 : 1;
      gate.group.position.y = applying ? 0.94 : 0.56;
      gateLabel(
        applying ? "Store move in progress" : "Store move idle",
        applying ? "caution" : "ink",
      );

      // HostCommitStamped checks mint provenance even when CutReady still passes.
      const host = journal.at(-1)!.bases;
      const torn: string[] = [];
      const open: string[] = [];
      for (const { domain, stamp, name, readout } of bays) {
        const frame = frames[domain];
        const birth = journal.find(
          (entry) => compareBasis(entry.bases[domain], host[domain]) === 0,
        )!;
        const stamped =
          compareBasis(frame.basis, host[domain]) === 0 &&
          domains.every((key) => compareBasis(frame.vector[key], birth.bases[key]) === 0);
        if (!stamped) torn.push(domain);
        if (!frameClosed(frames, domain)) open.push(domain);
        stamp.tone =
          !stamped || open.includes(domain) || (domain === "Machine" && frame.value === "failure")
            ? "alarm"
            : "host";
        name(domain, p.ink);
        readout(basisText(frame.basis), p.ink);
      }
      const faults = [
        torn.length ? `Torn stamp in ${torn.join(", ")}` : "",
        open.length ? `Open dependencies in ${open.join(", ")}` : "",
        frames.Machine?.value === "failure" ? "Machine poll failed" : "",
      ].filter(Boolean);
      framesLabel(
        faults.join(" · ") || "Live bases form a closed cut",
        faults.length ? "alarm" : "host",
      );

      const shownClosed = domains.every((domain) => frameClosed(browser.shown, domain));
      const synced =
        browser.sync === "ready" &&
        domains.every((domain) => compareBasis(browser.shown[domain].basis, host[domain]) === 0);
      beacon.tone =
        !shownClosed || browser.sync === "gap"
          ? "alarm"
          : synced
            ? "done"
            : browser.sync === "ready"
              ? "host"
              : browser.sync === "in-flight"
                ? "pea"
                : "caution";
      painted.forEach(({ domain, frame, readout }) => {
        frame.tone = !frameClosed(browser.shown, domain) ? "alarm" : synced ? "done" : "host";
        readout(basisText(browser.shown[domain].basis), p.ink);
      });
      browserLabel(
        `${browser.sync} · ${browser.queue.length}/${capacity} queued · painted #${browser.sequence} ${shownClosed ? "(closed)" : "(open cut)"}`,
        beacon.tone,
      );
      stalls.forEach(({ delta, readout }, index) => {
        const queued = browser.queue[index];
        delta.group.visible = queued !== undefined;
        readout(queued ? `Delta ${queued.sequence}` : "", p.ink);
      });
      delivery.active = browser.sync === "ready" && browser.queue.length > 0;
      delivery.tubeMat.color.setHex(p.edgeSoft);
      delivery.beadMat.color.setHex(p.pea);
      delivery.beadMat.emissive.setHex(p.pea);
      tickTrack(delivery, motionTime);

      const active = act.phase === "submitted" || act.phase === "admitted";
      const accepted = act.phase === "committed" || act.phase === "dispatched";
      const refused = act.phase === "refused" || act.phase === "dispatch-refused";
      carriage.tone = accepted
        ? "done"
        : refused || (active && applying)
          ? "caution"
          : active
            ? "pea"
            : "slabAlt";
      carriage.group.position.x = refused
        ? -6.4
        : accepted
          ? 4.8
          : applying && active
            ? -4.2
            : active
              ? 0
              : -2.1;
      const reads = Object.entries(act.reads ?? {}).flatMap(([domain, basis]) =>
        basis ? [`${domain} ${basisText(basis)}`] : [],
      );
      actLabel(
        [
          act.kind ? `${act.kind} ${act.phase}` : act.phase,
          ...reads,
          act.phase === "admitted" && act.fence
            ? `Open ID ${act.fence.openId} / live ${nativeOpen}`
            : "",
          applying ? "Save As locked" : "",
        ]
          .filter(Boolean)
          .join(" · "),
        carriage.tone === "slabAlt" ? "ink" : carriage.tone,
      );
      labels.get("var:act")!.worldPos[0] = carriage.group.position.x;

      for (const { mat, edges, tone } of blocks) {
        mat.color.setHex(p[tone]);
        (edges.material as THREE.LineBasicMaterial).color.setHex(p.edge);
      }
    },
    tick(time, _wallTime, _dt, paused) {
      if (paused) return;
      motionTime = time;
      tickTrack(delivery, motionTime);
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
      materials.forEach((material) => {
        if (material instanceof THREE.MeshBasicMaterial) material.map?.dispose();
        material.dispose();
      });
    },
  };
  layout.applyState(snapshot, palette);
  return layout;
}
