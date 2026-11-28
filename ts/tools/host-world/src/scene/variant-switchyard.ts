import * as THREE from "three";
import { cssHex, type ThemePalette } from "../palette";
import {
  isMisrouted,
  isRefused,
  nameActor,
  nameDoc,
  nameJob,
  nameRevit,
  nameSource,
  PHASE_WORDS,
  type Tone,
} from "../parts-catalog";
import type { HostWorldState, PickableInfo } from "../types";
import {
  firePulse,
  makeArchBox,
  makeArchCylinder,
  makeDocVisual,
  makeGlyphPlate,
  makeIsolationCage,
  makePulse,
  makeStrut,
  makeTicketVisual,
  makeTrack,
  setFolioSheets,
  tagPickable,
  tickPulse,
  tickTrack,
  type AnimatedTrack,
  type DocVisual,
  type Pulse,
  type TicketVisual,
} from "./geometry-kit";
import { hostWorldTopologyKey, isRevitDamaged, type WorldLayout } from "./layout-contract";

/** A pin plus the meaning its colour claims; stage.ts reads `tone` (I3: one hue, one word). */
type ToneInfo = PickableInfo & { tone?: Tone; priority?: number };

// Surface heights (plinth top is y = 0). Ticket groups have their origin at their base.
const FLOOR_Y = 0.12; // stall plates and floor conveyor
const HOST_Y = 0.9; // top of the kernel manifold
const BAY_Y = 0.3; // recessed Revit bay floor
const BRIDGE_Y = 4.25; // off-Revit bypass deck centre
const DRUM_RIBS = 16;
const STALL_X = [4.25, 3.3, 2.35]; // FIFO stalls 1, 2, 3 outside each bay's entry

interface RevitBay {
  id: string;
  z: number;
  anchor: THREE.Vector3;
  gatePass: THREE.Vector3;
  rimMats: THREE.MeshStandardMaterial[];
  shards: Array<{ group: THREE.Group; mat: THREE.MeshStandardMaterial; home: THREE.Vector3 }>;
  cageLineMat: THREE.LineBasicMaterial;
  cageGlassMat: THREE.MeshStandardMaterial;
  pistonRig: THREE.Group;
  ram: THREE.Group;
  pistonMats: THREE.MeshStandardMaterial[];
  lockRing: THREE.Group;
  dialog: THREE.Group;
  dialogMat: THREE.MeshStandardMaterial;
  stallMats: THREE.MeshStandardMaterial[];
  queueTrack: AnimatedTrack;
  phase: string;
  inc: number;
  queueLen: number;
}

interface PathTicket {
  visual: TicketVisual;
  lastSeq: number;
  lastStage: string;
  waypoints: THREE.Vector3[];
  wpIndex: number;
  arrival: { color: number } | null;
}

interface ActorDock {
  anchor: THREE.Vector3;
  ringMat: THREE.MeshBasicMaterial;
  arrowMat: THREE.MeshBasicMaterial;
  track: AnimatedTrack;
  lit: boolean;
}

function distributeZ(index: number, count: number, spacing: number): number {
  if (count <= 1) return 0;
  return (index - (count - 1) / 2) * spacing;
}

const ramHeight = (phase: string) => ({ busy: 0.85, crashed: 0.05, hung: 0.92 })[phase] ?? 1.15;
const fenceChecks = new Set(["NeverTargetsWrongDoc", "FencedTargetIgnoresActiveTab"]);

function disposeMeshes(group: THREE.Group) {
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>();
  group.traverse((object) => {
    if (!(object instanceof THREE.Mesh || object instanceof THREE.LineSegments)) return;
    resources.add(object.geometry);
    const materials: THREE.Material[] = Array.isArray(object.material)
      ? object.material
      : [object.material];
    for (const material of materials) {
      if (material instanceof THREE.MeshBasicMaterial && material.map) resources.add(material.map);
      resources.add(material);
    }
  });
  for (const resource of resources) resource.dispose();
}

/**
 * Switchyard: pure dynamic 3D projection of HostWorld.tla state.
 * Actors, Revits, Documents, Off-Revit lanes, and Operation capsules are generated
 * directly from the TLC state domains so editing HostWorld.tla rebuilds the geometry.
 * Every track and ticket moves strictly from causal TLA+ state (zero idle theater).
 */
export function createSwitchyardLayout(
  initialState: HostWorldState,
  palette: ThemePalette,
): WorldLayout {
  const pal = palette;
  const root = new THREE.Group();
  const topologyKey = hostWorldTopologyKey(initialState);
  const partAnchors = new Map<string, THREE.Vector3>();

  const actorIds = Object.keys(initialState.actors).sort();
  const revitIds = Object.keys(initialState.revitPhase).sort();
  const docIds = Object.keys(initialState.docs).sort();
  const offJobIds = Object.keys(initialState.offThread).sort();
  const opSlotIds = Object.keys(initialState.ops).sort((a, b) => Number(a) - Number(b));
  const consumerIds = Object.keys(initialState.consumers ?? {}).sort();

  const maxRows = Math.max(actorIds.length, revitIds.length, 3);
  const rowSpacing = 4.0;
  const spanZ = Math.max(12, maxRows * rowSpacing + 2.4);
  const spineLen = Math.max(9.6, (revitIds.length - 1) * rowSpacing + 3.0);
  const gateHalfZ = spineLen / 2 - 0.45;
  const bypassDepth = Math.max(1.5, offJobIds.length * 0.56 + 0.4);
  const bypassZ = -gateHalfZ - 0.55 - bypassDepth / 2;
  const plinthD = Math.max(spanZ + 2.2, 2 * (Math.abs(bypassZ) + bypassDepth / 2 + 0.9));

  // Drafting floor plinth sized dynamically to the spec's entity count
  const floor = makeArchBox(27, 0.28, plinthD, pal.desk, pal.edgeSoft);
  floor.group.position.set(1.3, -0.14, 0);
  root.add(floor.group);

  // ---------------------------------------------------------------- LEFT: Actors Dock (DOMAIN actors)
  const docks = new Map<string, ActorDock>();
  actorIds.forEach((aId, idx) => {
    const z = distributeZ(idx, actorIds.length, 3.8);
    const isHuman = initialState.actors[aId]?.role === "human";
    const color = isHuman ? pal.ink : pal.pea;
    const partId = `actor-${aId}`;
    const X = -8.6;

    const dock = makeArchBox(2.3, 0.5, 2.3, pal.slab, pal.edge, { partId });
    dock.group.position.set(X, 0.25, z);
    root.add(dock.group);

    // Dispatch indicators: a ring on the dock deck and a chevron aimed at the host light while this actor sends.
    const ringMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.86, 0.98, 40), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(X, 0.505, z);
    root.add(ring);
    const arrowMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
    });
    const arrowShape = new THREE.Shape([
      new THREE.Vector2(0, 0.26),
      new THREE.Vector2(0.32, 0),
      new THREE.Vector2(0, -0.26),
    ]);
    const arrow = new THREE.Mesh(new THREE.ShapeGeometry(arrowShape), arrowMat);
    arrow.rotation.x = -Math.PI / 2;
    arrow.position.set(X + 0.78, 0.506, z);
    root.add(arrow);

    const figure = new THREE.Group();
    if (isHuman) {
      // Engineer at a drafting desk facing the host: legs, desktop, monitor, keyboard, seated figure.
      for (const lz of [-0.62, 0.62]) {
        const leg = makeArchBox(0.6, 0.7, 0.06, pal.slab, pal.edge);
        leg.group.position.set(0.15, 0.85, lz);
        figure.add(leg.group);
      }
      const top = makeArchBox(0.9, 0.07, 1.45, pal.slab, pal.edge);
      top.group.position.set(0.15, 1.235, 0);
      const monitor = makeArchBox(0.06, 0.6, 0.98, pal.ink, pal.edge);
      monitor.group.position.set(0.46, 1.62, 0);
      monitor.group.rotation.z = 0.08;
      const screen = new THREE.Mesh(
        new THREE.PlaneGeometry(0.88, 0.5),
        new THREE.MeshBasicMaterial({ color: pal.paper }),
      );
      screen.rotation.y = -Math.PI / 2;
      screen.position.set(-0.035, 0, 0);
      monitor.group.add(screen);
      const neck = makeArchBox(0.08, 0.16, 0.08, pal.ink, pal.edge);
      neck.group.position.set(0.48, 1.33, 0);
      const keys = makeArchBox(0.26, 0.03, 0.62, pal.edgeSoft, pal.edge);
      keys.group.position.set(0.02, 1.285, 0);
      const seat = makeArchBox(0.5, 0.42, 0.5, pal.slabAlt, pal.edge);
      seat.group.position.set(-0.62, 0.71, 0);
      const torso = makeArchBox(0.3, 0.62, 0.48, color, pal.edge);
      torso.group.position.set(-0.6, 1.23, 0);
      const head = new THREE.Mesh(
        new THREE.SphereGeometry(0.17, 20, 14),
        new THREE.MeshStandardMaterial({ color, roughness: 0.6 }),
      );
      head.position.set(-0.56, 1.72, 0);
      head.castShadow = true;
      figure.add(top.group, monitor.group, neck.group, keys.group, seat.group, torso.group, head);
    } else {
      // Pea agent dock with a triangular prism and an octahedral crown.
      const plinth = makeArchCylinder(0.55, 0.62, 0.16, 6, pal.slabAlt, pal.edge);
      plinth.group.position.y = 0.58;
      const prism = makeArchCylinder(0.52, 0.52, 0.95, 3, color, pal.edge, { roughness: 0.45 });
      prism.group.position.y = 1.25;
      const crown = new THREE.Group();
      const octGeo = new THREE.OctahedronGeometry(0.32);
      const oct = new THREE.Mesh(
        octGeo,
        new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.1 }),
      );
      oct.castShadow = true;
      crown.add(
        oct,
        new THREE.LineSegments(
          new THREE.EdgesGeometry(octGeo),
          new THREE.LineBasicMaterial({ color: pal.edge }),
        ),
      );
      crown.position.y = 2.08;
      const stem = makeArchCylinder(0.05, 0.05, 0.22, 8, pal.edge, pal.edge);
      stem.group.position.y = 1.82;
      figure.add(plinth.group, prism.group, stem.group, crown);
    }
    figure.position.set(X, 0, z);
    tagPickable(figure, partId);
    root.add(figure);

    const anchor = new THREE.Vector3(X, 2.55, z);
    partAnchors.set(partId, anchor);

    const track = makeTrack(
      [
        new THREE.Vector3(X + 1.2, 0.5, z),
        new THREE.Vector3(-4.6, 0.55, z * 0.7),
        new THREE.Vector3(-2.9, HOST_Y - 0.05, z * 0.38),
      ],
      pal.edgeSoft,
      color,
      { beadCount: 3, speed: 0.35, partId },
    );
    track.active = false;
    root.add(track.group);
    docks.set(aId, { anchor, ringMat, arrowMat, track, lit: false });
  });

  // ---------------------------------------------------------------- CENTRE: Pe.Host Kernel Spine
  // Stepped manifold: three tiers, the top tier edged in host blue.
  const tiers = [
    { w: 4.6, d: spineLen + 0.9, y: 0.15, color: pal.slabAlt, edge: pal.edge },
    { w: 4.0, d: spineLen + 0.4, y: 0.45, color: pal.slab, edge: pal.edge },
    { w: 3.4, d: spineLen - 0.1, y: 0.75, color: pal.slabAlt, edge: pal.host },
  ].map((t) => {
    const b = makeArchBox(t.w, 0.3, t.d, t.color, t.edge, { partId: "host-kernel" });
    b.group.position.set(-0.6, t.y, 0);
    root.add(b.group);
    return b;
  });
  const hostTop = tiers[2]!;
  partAnchors.set("host-kernel", new THREE.Vector3(-0.6, HOST_Y + 0.3, spineLen / 2 - 0.6));

  function stationBox(
    parent: THREE.Group,
    partId: string,
    size: PickableInfo["worldPos"],
    pos: PickableInfo["worldPos"],
    color: number,
  ) {
    const box = makeArchBox(...size, color, pal.edge, { partId });
    box.group.position.set(...pos);
    parent.add(box.group);
    return box.mat;
  }

  const holdId = "human-hold";
  const holdX = -1.45;
  const holdZ = gateHalfZ + 1.5;
  const parkingColumns = Math.max(1, Math.min(3, opSlotIds.length));
  const parkingRows = Math.ceil(opSlotIds.length / parkingColumns);
  stationBox(
    root,
    holdId,
    [parkingColumns * 0.69 + 0.36, 0.32, parkingRows * 0.72 + 0.34],
    [holdX, 0.16, holdZ],
    pal.slab,
  );
  const holdBeam = stationBox(
    root,
    holdId,
    [parkingColumns * 0.69 + 0.16, 0.08, 0.12],
    [holdX, 0.36, holdZ + parkingRows * 0.36],
    pal.slabAlt,
  );
  partAnchors.set(holdId, new THREE.Vector3(holdX, 0.95, holdZ));
  const holdSeats = new Map(
    opSlotIds.map((slot, i) => {
      const x = holdX + distributeZ(i % parkingColumns, parkingColumns, 0.69);
      const z = holdZ + distributeZ(Math.floor(i / parkingColumns), parkingRows, 0.72);
      stationBox(root, holdId, [0.6, 0.06, 0.6], [x, 0.35, z], pal.recess);
      return [slot, new THREE.Vector3(x, 0.38, z)];
    }),
  );

  const consumersId = "consumers-rail";
  const consumersX = -3.65;
  const consumersZ = -spineLen / 2 + 1.62;
  const consumersSpan = consumerIds.length * 0.96 + 0.3;
  if (consumerIds.length) {
    stationBox(
      root,
      consumersId,
      [1.46, 0.34, consumersSpan],
      [consumersX, 0.17, consumersZ],
      pal.slab,
    );
    stationBox(
      root,
      consumersId,
      [0.5, 0.14, consumersSpan],
      [consumersX + 0.86, 0.21, consumersZ],
      pal.edgeSoft,
    );
    partAnchors.set(consumersId, new THREE.Vector3(consumersX, 0.9, consumersZ));
  }
  const consumerModules = new Map(
    consumerIds.map((id, i) => {
      const z = consumersZ + distributeZ(i, consumerIds.length, 0.96);
      const mat = stationBox(
        root,
        consumersId,
        [1.2, 0.2, 0.78],
        [consumersX, 0.44, z],
        pal.slabAlt,
      );
      const glyph = makeGlyphPlate(id.toUpperCase(), 1.1, cssHex(pal.ink));
      glyph.mesh.position.set(consumersX, 0.545, z);
      root.add(glyph.mesh);
      return [id, { mat, fault: false, flash: 0 }];
    }),
  );

  // Durable Action Journal drum: ribbed, on a cradle, indexed one rib per published cut.
  const drumPos = new THREE.Vector3(-1.4, HOST_Y, -spineLen * 0.22);
  for (const dz of [-0.6, 0.6]) {
    const cradle = makeArchBox(1.5, 0.22, 0.24, pal.slab, pal.edge, { partId: "journal-drum" });
    cradle.group.position.set(drumPos.x, HOST_Y + 0.11, drumPos.z + dz);
    root.add(cradle.group);
  }
  const drum = new THREE.Group();
  const drumCore = makeArchCylinder(0.78, 0.78, 1.3, 32, pal.host, pal.edge, {
    partId: "journal-drum",
    metalness: 0.2,
  });
  drum.add(drumCore.group);
  const ribMat = new THREE.MeshStandardMaterial({
    color: pal.slab,
    roughness: 0.5,
    metalness: 0.2,
  });
  const ribGeo = new THREE.BoxGeometry(0.1, 1.16, 0.09);
  const ribEdge = new THREE.EdgesGeometry(ribGeo);
  const ribLine = new THREE.LineBasicMaterial({ color: pal.edge, transparent: true, opacity: 0.6 });
  for (let i = 0; i < DRUM_RIBS; i++) {
    const a = (i / DRUM_RIBS) * Math.PI * 2;
    const rib = new THREE.Mesh(ribGeo, ribMat);
    rib.add(new THREE.LineSegments(ribEdge, ribLine));
    rib.position.set(Math.cos(a) * 0.8, 0, Math.sin(a) * 0.8);
    rib.rotation.y = -a;
    rib.castShadow = true;
    drum.add(rib);
  }
  for (const by of [-0.6, 0.6]) {
    const band = new THREE.Mesh(
      new THREE.TorusGeometry(0.82, 0.04, 8, 40),
      new THREE.MeshStandardMaterial({ color: pal.edge, metalness: 0.4, roughness: 0.4 }),
    );
    band.rotation.x = Math.PI / 2;
    band.position.y = by;
    drum.add(band);
  }
  drum.position.set(drumPos.x, HOST_Y + 0.22 + 0.65, drumPos.z);
  tagPickable(drum, "journal-drum");
  root.add(drum);
  // Fixed index pointer facing the viewer; its lamp flashes done-green when a write is committed.
  const pointer = makeArchBox(0.16, 0.5, 0.34, pal.slab, pal.edge, { partId: "journal-drum" });
  pointer.group.position.set(drumPos.x, HOST_Y + 0.87, drumPos.z + 1.02);
  root.add(pointer.group);
  const lampMat = new THREE.MeshStandardMaterial({
    color: pal.slabAlt,
    emissive: pal.done,
    emissiveIntensity: 0,
  });
  const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.12), lampMat);
  lamp.position.set(drumPos.x, HOST_Y + 1.16, drumPos.z + 1.02);
  root.add(lamp);
  partAnchors.set("journal-drum", new THREE.Vector3(drumPos.x, HOST_Y + 1.7, drumPos.z));

  // OpenFence Gate: portal pillars, lintel, scanner comb, scan beam, deflection spark and refused chute.
  const GX = 0.75;
  const gateTop = 3.35;
  const pillarL = makeArchBox(0.34, gateTop, 0.4, pal.host, pal.edge, { partId: "fence-gate" });
  pillarL.group.position.set(GX, gateTop / 2, -gateHalfZ);
  const pillarR = makeArchBox(0.34, gateTop, 0.4, pal.host, pal.edge, { partId: "fence-gate" });
  pillarR.group.position.set(GX, gateTop / 2, gateHalfZ);
  const lintel = makeArchBox(0.56, 0.4, gateHalfZ * 2 + 0.5, pal.host, pal.edge, {
    partId: "fence-gate",
  });
  lintel.group.position.set(GX, gateTop + 0.2, 0);
  root.add(pillarL.group, pillarR.group, lintel.group);
  const gateMats = [pillarL.mat, pillarR.mat, lintel.mat];
  const slatMat = new THREE.MeshStandardMaterial({
    color: pal.slab,
    roughness: 0.5,
    metalness: 0.2,
  });
  const slatGeo = new THREE.BoxGeometry(0.06, 0.5, 0.2);
  for (let sz = -gateHalfZ + 0.45; sz <= gateHalfZ - 0.44; sz += 0.42) {
    const slat = new THREE.Mesh(slatGeo, slatMat);
    slat.position.set(GX, gateTop - 0.25, sz);
    slat.castShadow = true;
    slat.add(new THREE.LineSegments(new THREE.EdgesGeometry(slatGeo), ribLine));
    slat.userData.partId = "fence-gate";
    root.add(slat);
  }
  const beamMat = new THREE.MeshBasicMaterial({
    color: pal.host,
    transparent: true,
    opacity: 0.05,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const beamH = gateTop - 0.5 - HOST_Y;
  const beam = new THREE.Mesh(new THREE.PlaneGeometry(gateHalfZ * 2 - 0.4, beamH), beamMat);
  beam.rotation.y = Math.PI / 2;
  beam.position.set(GX, HOST_Y + beamH / 2, 0);
  root.add(beam);
  const scanBarMat = new THREE.MeshBasicMaterial({
    color: pal.host,
    transparent: true,
    opacity: 0,
  });
  const scanBar = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.05, gateHalfZ * 2 - 0.4),
    scanBarMat,
  );
  scanBar.position.set(GX, gateTop - 0.5, 0);
  root.add(scanBar);
  const spark = new THREE.Group();
  const sparkMat = new THREE.MeshBasicMaterial({
    color: pal.caution,
    transparent: true,
    opacity: 0,
  });
  for (let i = 0; i < 8; i++) {
    const ray = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.55), sparkMat);
    const a = (i / 8) * Math.PI * 2;
    ray.position.set(0, Math.sin(a) * 0.35, Math.cos(a) * 0.35);
    ray.rotation.x = -a;
    spark.add(ray);
  }
  spark.visible = false;
  root.add(spark);
  partAnchors.set("fence-gate", new THREE.Vector3(GX, gateTop + 0.5, 0));

  // Refused chute: slopes from the south end of the gate down into a caution-edged bin.
  const chuteX = GX + 0.62;
  const chuteZ0 = gateHalfZ + 0.2;
  const binZ = gateHalfZ + 1.75;
  const chuteZ1 = binZ - 0.5;
  const chuteLen = Math.hypot(chuteZ1 - chuteZ0, HOST_Y - 0.35);
  const chute = makeArchBox(0.8, 0.06, chuteLen, pal.recess, pal.caution, { partId: "fence-bin" });
  chute.group.position.set(chuteX, (HOST_Y + 0.35) / 2, (chuteZ0 + chuteZ1) / 2);
  chute.group.rotation.x = Math.atan2(HOST_Y - 0.35, chuteZ1 - chuteZ0);
  root.add(chute.group);
  const binBase = makeArchBox(1.6, 0.1, 1.15, pal.recess, pal.caution, { partId: "fence-bin" });
  binBase.group.position.set(chuteX, 0.05, binZ);
  root.add(binBase.group);
  for (const [w, d, x, z] of [
    [1.6, 0.08, chuteX, binZ + 0.54],
    [0.08, 1.15, chuteX - 0.76, binZ],
    [0.08, 1.15, chuteX + 0.76, binZ],
  ] as const) {
    const wall = makeArchBox(w, 0.36, d, pal.slab, pal.caution, { partId: "fence-bin" });
    wall.group.position.set(x, 0.18, z);
    root.add(wall.group);
  }
  const binAnchor = new THREE.Vector3(chuteX, 0.1, binZ);
  partAnchors.set("fence-bin", new THREE.Vector3(chuteX, 0.9, binZ));

  // ---------------------------------------------------------------- OVERHEAD: Off-Revit Compute Bypass (DOMAIN offThread)
  const bridgeX0 = -7.6;
  const bridgeX1 = 5.2;
  const bridgeW = bridgeX1 - bridgeX0;
  const bridgeCX = (bridgeX0 + bridgeX1) / 2;
  const deck = makeArchBox(bridgeW, 0.24, bypassDepth, pal.slab, pal.edge, {
    partId: "offthread-bay",
  });
  deck.group.position.set(bridgeCX, BRIDGE_Y, bypassZ);
  root.add(deck.group);
  const deckUnder = BRIDGE_Y - 0.12;
  const chordY = deckUnder - 0.62;
  const sideZ = [bypassZ - bypassDepth / 2 + 0.1, bypassZ + bypassDepth / 2 - 0.1];
  const member = (a: THREE.Vector3, b: THREE.Vector3, t: number) =>
    root.add(makeStrut(a, b, t, pal.slab, pal.edge, "offthread-bay"));
  // Warren truss under each deck edge: bottom chord plus alternating diagonals.
  const bays = Math.max(6, Math.round(bridgeW / 0.85));
  for (const z of sideZ) {
    member(
      new THREE.Vector3(bridgeX0 + 0.2, chordY, z),
      new THREE.Vector3(bridgeX1 - 0.2, chordY, z),
      0.1,
    );
    for (let i = 0; i < bays; i++) {
      const xa = bridgeX0 + 0.2 + (i / bays) * (bridgeW - 0.4);
      const xb = bridgeX0 + 0.2 + ((i + 1) / bays) * (bridgeW - 0.4);
      const up = i % 2 === 0;
      member(
        new THREE.Vector3(xa, up ? chordY : deckUnder, z),
        new THREE.Vector3(xb, up ? deckUnder : chordY, z),
        0.06,
      );
    }
  }
  // Column bents anchored to the plinth on footings, with a portal beam and X-bracing; placed clear of the lanes.
  for (const cx of [-6.6, -3.3, 3.0]) {
    for (const z of sideZ) {
      const foot = makeArchBox(0.62, 0.16, 0.62, pal.slabAlt, pal.edge, {
        partId: "offthread-bay",
      });
      foot.group.position.set(cx, 0.08, z);
      root.add(foot.group);
      member(new THREE.Vector3(cx, 0.16, z), new THREE.Vector3(cx, chordY, z), 0.26);
    }
    member(
      new THREE.Vector3(cx, chordY, sideZ[0]!),
      new THREE.Vector3(cx, chordY, sideZ[1]!),
      0.16,
    );
    member(
      new THREE.Vector3(cx, 0.9, sideZ[0]!),
      new THREE.Vector3(cx, chordY - 0.15, sideZ[1]!),
      0.05,
    );
    member(
      new THREE.Vector3(cx, 0.9, sideZ[1]!),
      new THREE.Vector3(cx, chordY - 0.15, sideZ[0]!),
      0.05,
    );
  }
  partAnchors.set("offthread-bay", new THREE.Vector3(bridgeX0 + 2.0, BRIDGE_Y + 0.5, bypassZ));

  const offTracks = new Map<string, AnimatedTrack>();
  offJobIds.forEach((jobId, idx) => {
    const zOff = distributeZ(idx, offJobIds.length, 0.52);
    const ot = makeTrack(
      [
        new THREE.Vector3(bridgeX0 + 0.4, BRIDGE_Y + 0.17, bypassZ + zOff),
        new THREE.Vector3(bridgeCX, BRIDGE_Y + 0.17, bypassZ + zOff),
        new THREE.Vector3(bridgeX1 - 0.4, BRIDGE_Y + 0.17, bypassZ + zOff),
      ],
      pal.edgeSoft,
      pal.host,
      { radius: 0.035, beadCount: 6, speed: 0.5, partId: "offthread-bay" },
    );
    ot.active = false;
    root.add(ot.group);
    offTracks.set(jobId, ot);
  });

  // ---------------------------------------------------------------- RIGHT: Quarantined Revit Bays (DOMAIN revitPhase)
  const BX = 7.4;
  const BW = 5.2;
  const BD = 3.2;
  const bayX0 = BX - BW / 2;
  const revitBays = new Map<string, RevitBay>();
  revitIds.forEach((rId, idx) => {
    const z = distributeZ(idx, revitIds.length, rowSpacing);
    const partId = `revit-${rId}`;

    // Rim with an entry gap on the west wall, around a recessed floor of three shards.
    const rimMats: THREE.MeshStandardMaterial[] = [];
    const rim = (w: number, d: number, x: number, rz: number) => {
      const r = makeArchBox(w, 0.56, d, pal.slab, pal.edge, { partId });
      r.group.position.set(x, 0.28, z + rz);
      root.add(r.group);
      rimMats.push(r.mat);
    };
    rim(BW, 0.26, BX, -BD / 2 + 0.13);
    rim(BW, 0.26, BX, BD / 2 - 0.13);
    rim(0.26, BD - 0.52, BX + BW / 2 - 0.13, 0);
    const gap = 1.0;
    const westLen = (BD - 0.52 - gap) / 2;
    rim(0.26, westLen, bayX0 + 0.13, -(gap + westLen) / 2);
    rim(0.26, westLen, bayX0 + 0.13, (gap + westLen) / 2);

    const innerX0 = bayX0 + 0.26;
    const innerW = BW - 0.52;
    const shardCuts = [0, 0.33, 0.68, 1];
    const shards = shardCuts.slice(0, -1).map((c, i) => {
      const w = (shardCuts[i + 1]! - c) * innerW - 0.02;
      const s = makeArchBox(w, 0.16, BD - 0.54, pal.recess, pal.edgeSoft, { partId });
      const home = new THREE.Vector3(innerX0 + c * innerW + w / 2 + 0.01, BAY_Y - 0.08, z);
      s.group.position.copy(home);
      root.add(s.group);
      return { group: s.group, mat: s.mat, home };
    });

    const cage = makeIsolationCage(BW + 0.25, 2.75, BD + 0.25, pal.edge, partId);
    cage.group.position.set(BX, 1.4, z);
    root.add(cage.group);

    // API Thread Piston: frame, crosshead, cylinder housing, and a ram whose head stamps the running op.
    const PX = bayX0 + 1.1;
    const pistonMats: THREE.MeshStandardMaterial[] = [];
    const pistonRig = new THREE.Group();
    const anvil = makeArchBox(0.9, 0.06, 0.9, pal.slabAlt, pal.edge);
    anvil.group.position.set(0, 0.03, 0);
    pistonRig.add(anvil.group);
    for (const pz of [-0.62, 0.62]) {
      const post = makeArchBox(0.14, 2.3, 0.14, pal.slab, pal.edge);
      post.group.position.set(0, 1.15, pz);
      pistonRig.add(post.group);
    }
    const crosshead = makeArchBox(0.5, 0.28, 1.5, pal.slab, pal.edge);
    crosshead.group.position.set(0, 2.36, 0);
    const housing = makeArchCylinder(0.3, 0.3, 0.62, 20, pal.slabAlt, pal.edge);
    housing.group.position.set(0, 1.91, 0);
    pistonMats.push(housing.mat);
    pistonRig.add(crosshead.group, housing.group);
    const ram = new THREE.Group();
    const rod = makeArchCylinder(0.07, 0.07, 1.1, 12, pal.edge, pal.edge, {
      metalness: 0.5,
      roughness: 0.3,
    });
    rod.group.position.y = 0.6;
    const head = makeArchBox(0.78, 0.12, 0.78, pal.slabAlt, pal.edge);
    head.group.position.y = 0.06;
    pistonMats.push(head.mat);
    ram.add(rod.group, head.group);
    ram.position.y = 1.15;
    pistonRig.add(ram);
    // Hung: a frozen lock ring clamped around the housing.
    const lockRing = new THREE.Group();
    const lock = new THREE.Mesh(
      new THREE.TorusGeometry(0.46, 0.07, 10, 32),
      new THREE.MeshStandardMaterial({
        color: pal.alarm,
        emissive: pal.alarm,
        emissiveIntensity: 0.4,
      }),
    );
    lock.rotation.x = Math.PI / 2;
    lockRing.add(lock);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const clamp = new THREE.Mesh(
        new THREE.BoxGeometry(0.16, 0.24, 0.16),
        new THREE.MeshStandardMaterial({
          color: pal.caution,
          emissive: pal.caution,
          emissiveIntensity: 0.3,
        }),
      );
      clamp.position.set(Math.cos(a) * 0.46, 0, Math.sin(a) * 0.46);
      lockRing.add(clamp);
    }
    lockRing.position.y = 1.91;
    lockRing.visible = false;
    pistonRig.add(lockRing);
    pistonRig.position.set(PX, BAY_Y, z);
    tagPickable(pistonRig, partId);
    root.add(pistonRig);

    // Modal: a crimson dialog slab that slams down across the entry, with a title bar and a "!" face.
    const dialog = new THREE.Group();
    const slab = makeArchBox(0.16, 1.6, gap + 0.9, pal.alarm, pal.edge, { opacity: 0.95 });
    const dialogMat = slab.mat;
    const titleBar = makeArchBox(0.18, 0.22, gap + 0.9, pal.ink, pal.edge);
    titleBar.group.position.y = 0.7;
    const face = makeArchBox(0.02, 1.0, gap + 0.5, pal.paper, pal.edge);
    face.group.position.set(-0.09, -0.12, 0);
    const bang = makeGlyphPlate("!", 0.8, cssHex(pal.alarm));
    bang.mesh.rotation.set(0, -Math.PI / 2, 0);
    bang.mesh.position.set(-0.105, -0.12, 0);
    dialog.add(slab.group, titleBar.group, face.group, bang.mesh);
    dialog.position.set(bayX0 - 0.05, 3.6, z);
    dialog.visible = false;
    tagPickable(dialog, partId);
    root.add(dialog);

    // Numbered FIFO stalls 1, 2, 3 outside the entry.
    const stallMats = STALL_X.map((sx, i) => {
      const st = makeArchBox(0.82, FLOOR_Y, 0.82, pal.slab, pal.edge, { partId });
      st.group.position.set(sx, FLOOR_Y / 2, z);
      root.add(st.group);
      const num = makeGlyphPlate(String(i + 1), 0.78, cssHex(pal.ink));
      num.mesh.position.set(sx, FLOOR_Y + 0.004, z);
      root.add(num.mesh);
      return st.mat;
    });

    const gatePass = new THREE.Vector3(GX, HOST_Y, z * 0.65);
    // Side guide rail beside the stalls: beads run only while this bay is healthy and has traffic.
    const qTrack = makeTrack(
      [
        new THREE.Vector3(GX + 0.5, HOST_Y - 0.05, z * 0.65 + 0.5),
        new THREE.Vector3(1.9, 0.14, z * 0.85 + 0.55),
        new THREE.Vector3(STALL_X[2]!, 0.1, z + 0.56),
        new THREE.Vector3(STALL_X[0]!, 0.1, z + 0.56),
        new THREE.Vector3(bayX0 + 0.1, 0.32, z + 0.42),
      ],
      pal.edgeSoft,
      pal.host,
      { radius: 0.045, beadCount: 4, speed: 0.32, partId },
    );
    qTrack.active = false;
    root.add(qTrack.group);

    const anchor = new THREE.Vector3(BX + 0.6, 3.05, z);
    partAnchors.set(partId, anchor);
    revitBays.set(rId, {
      id: rId,
      z,
      anchor,
      gatePass,
      rimMats,
      shards,
      cageLineMat: cage.lineMat,
      cageGlassMat: cage.glassMat,
      pistonRig,
      ram,
      pistonMats,
      lockRing,
      dialog,
      dialogMat,
      stallMats,
      queueTrack: qTrack,
      phase: "ready",
      inc: 1,
      queueLen: 0,
    });
  });
  const tracks = [
    ...Array.from(docks.values(), ({ track }) => track),
    ...offTracks.values(),
    ...Array.from(revitBays.values(), ({ queueTrack }) => queueTrack),
  ];
  const execPoint = (bay: RevitBay) => new THREE.Vector3(bayX0 + 1.1, BAY_Y + 0.06, bay.z);
  const entryPoint = (bay: RevitBay) => new THREE.Vector3(bayX0 - 0.15, FLOOR_Y, bay.z);
  const rampFoot = (bay: RevitBay) => new THREE.Vector3(1.95, FLOOR_Y, bay.z * 0.85);

  // ---------------------------------------------------------------- Documents (DOMAIN docs, seated in their owning bay)
  const docVisuals = new Map<string, DocVisual>(
    docIds.map((docId) => {
      const dv = makeDocVisual(pal, `doc-${docId}`, pal.host);
      root.add(dv.group);
      return [docId, dv];
    }),
  );

  const sourceRailId = "source-rail";
  const sourceRailX = BX + BW / 2 + 1.07;
  const sourceRail = new THREE.Group();
  root.add(sourceRail);
  const sourceRailAnchor = new THREE.Vector3(sourceRailX + 1.1, 1.2, 0);
  partAnchors.set(sourceRailId, sourceRailAnchor);
  let sourceRailKey = "";

  function applySources(edges: HostWorldState["sources"]) {
    const key = JSON.stringify(edges);
    if (key === sourceRailKey) return;
    sourceRailKey = key;
    disposeMeshes(sourceRail);
    sourceRail.clear();
    const nodes = [...new Set(edges.flatMap(({ from, to }) => [from, to]))];
    const mintedSources = new Map(
      edges
        .filter(({ kind }) => kind === "detach" || kind === "saveas")
        .map(({ to, source }) => [to, source]),
    );
    const nodeStride = Math.min(2.1, spineLen / nodes.length);
    stationBox(
      sourceRail,
      sourceRailId,
      [3.55, 0.22, Math.max(2, nodes.length * nodeStride + 0.85)],
      [sourceRailX + 1.3, 0.11, 0],
      pal.slab,
    );
    const nodeZ = new Map(
      nodes.map((node, index) => [node, distributeZ(index, nodes.length, nodeStride)]),
    );
    const postHeight = 0.65 + Math.max(0, edges.length - 2) * 0.14;
    for (const [node, z] of nodeZ) {
      const source = mintedSources.get(node) ?? (node.startsWith("src_") ? node : undefined);
      stationBox(
        sourceRail,
        sourceRailId,
        [1, postHeight, 0.83],
        [sourceRailX, 0.22 + postHeight / 2, z],
        source ? pal.slabAlt : pal.paper,
      );
      const caption = source ? nameSource(source).replace(/ Source$/, "") : node.replace(/^d_/, "");
      const label = makeGlyphPlate(caption.toUpperCase(), 0.93, cssHex(pal.ink));
      label.mesh.position.set(sourceRailX, 0.222 + postHeight, z);
      sourceRail.add(label.mesh);
    }
    edges.forEach(({ from, to, maturity }, index) => {
      const z0 = nodeZ.get(from)!;
      const z1 = nodeZ.get(to)!;
      const y = 0.6 + index * 0.14;
      const start = new THREE.Vector3(sourceRailX + 0.5, y, z0);
      const end = new THREE.Vector3(sourceRailX + 0.53, y, z1);
      const lane = sourceRailX + 1.1 + (index / Math.max(1, edges.length - 1)) * 1.6;
      const bends = [start, new THREE.Vector3(lane, y, z0), new THREE.Vector3(lane, y, z1), end];
      const ink = maturity === "live" ? pal.host : pal.caution;
      const bar = (a: THREE.Vector3, b: THREE.Vector3) => {
        if (a.distanceToSquared(b) > 0.0001)
          sourceRail.add(makeStrut(a, b, 0.062, ink, ink, sourceRailId));
      };
      for (let i = 1; i < bends.length; i++) {
        const a = bends[i - 1]!;
        const b = bends[i]!;
        const length = a.distanceTo(b);
        if (maturity === "live") bar(a, b);
        else
          for (let d = 0; d < length; d += 0.34) {
            bar(a.clone().lerp(b, d / length), a.clone().lerp(b, Math.min(1, (d + 0.2) / length)));
          }
      }
      for (const dz of [-0.18, 0.18]) bar(end, new THREE.Vector3(end.x + 0.28, y, z1 + dz));
    });
  }

  // ---------------------------------------------------------------- Operation capsules (DOMAIN ops)
  const tickets = new Map<string, PathTicket>();
  for (const slotId of opSlotIds) {
    const visual = makeTicketVisual(pal.edge);
    tagPickable(visual.group, `op-${slotId}`);
    root.add(visual.group);
    tickets.set(slotId, {
      visual,
      lastSeq: -1,
      lastStage: "empty",
      waypoints: [],
      wpIndex: 0,
      arrival: null,
    });
  }
  const pulses: Pulse[] = Array.from({ length: 6 }, () => {
    const p = makePulse();
    root.add(p.mesh);
    return p;
  });
  let pulseIdx = 0;
  const pulse = (at: THREE.Vector3, color: number) => {
    firePulse(pulses[pulseIdx]!, at.clone().setY(at.y + 0.02), color);
    pulseIdx = (pulseIdx + 1) % pulses.length;
  };

  let latestState: HostWorldState = initialState;
  let violated: string[] = [];
  let evalErrors: string[] = [];
  let targetDrumAngle = 0;
  let lastEventKey = "";
  // The first state after a (re)build is a reading, not a step: seat everything where it is, animate nothing.
  let primed = false;
  let motionPaused = false;
  let trackTime = 0;
  // Event flashes and tracks age on the scene's motion clock.
  let beamFlash = 0;
  let beamColor = pal.host;
  let lampFlash = 0;
  let sparkFlash = 0;

  return {
    id: "switchyard",
    topologyKey,
    root,
    presets: {
      iso: { pos: [3.7, 23.5, 32], target: [1.3, 1.2, 0] },
      top: { pos: [1.3, 34, 0.96], target: [1.3, 0, 0] },
      front: { pos: [-2.8, 9, 41], target: [1.3, 1.7, 0] },
      revits: { pos: [26.2, 26.3, 24.2], target: [2.4, 1.1, 0] },
    },
    applyState(snapshot, p) {
      const s = snapshot.state as unknown as HostWorldState;
      latestState = s;
      // An invariant that failed to evaluate is not a verdict (house law 2): track it apart from violations.
      const checks = snapshot.invariants.filter(({ name }) => fenceChecks.has(name));
      violated = checks.filter((i) => !i.ok && !i.error).map((i) => i.name);
      evalErrors = checks.filter((i) => !i.ok && i.error).map((i) => i.name);
      targetDrumAngle = s.cutRev * ((Math.PI * 2) / DRUM_RIBS);
      const le = s.lastEvent;
      const leOp = le && le.opSlot ? s.ops[String(le.opSlot)] : undefined;
      const eventKey = `${snapshot.stepIndex}:${le?.action}:${s.cutRev}`;
      const freshEvent = primed && eventKey !== lastEventKey;
      lastEventKey = eventKey;
      const settle = !primed || motionPaused;
      if (settle) {
        drum.rotation.y = targetDrumAngle;
        for (const item of pulses) item.mesh.visible = false;
      }
      if (freshEvent) trackTime = 1;
      applySources(s.sources ?? []);
      const held = Object.values(s.ops).some((op) => op.stage === "held_for_human");
      holdBeam.color.setHex(held ? p.caution : p.slabAlt);

      const sharedCut = new Set(consumerIds.map((id) => s.consumers[id]!.cut)).size <= 1;
      for (const [id, module] of consumerModules) {
        const { cut, torn } = s.consumers[id]!;
        const fault = torn || !sharedCut || cut > s.cutRev;
        const synced = !fault && cut === s.cutRev;
        if (fault && !module.fault && freshEvent) module.flash = 1;
        else if (!fault) module.flash = 0;
        module.fault = fault;
        const color = fault ? p.alarm : synced ? p.done : p.slabAlt;
        module.mat.color.setHex(color);
        module.mat.emissive.setHex(color);
        module.mat.emissiveIntensity = fault ? 0.25 : synced ? 0.32 : 0;
      }

      // Host & OpenFence
      hostTop.mat.color.setHex(s.hostPhase === "crashed" ? p.alarm : p.slabAlt);
      for (const m of gateMats) m.color.setHex(violated.length ? p.alarm : p.host);
      if (freshEvent) beamFlash = lampFlash = sparkFlash = 0;
      if (freshEvent && le) {
        if (le.action === "DispatchToRevit") {
          beamFlash = 1;
          beamColor = leOp && (!leOp.validAtApply || isMisrouted(leOp)) ? p.alarm : p.host;
        } else if (le.action.startsWith("Refuse")) {
          beamFlash = 1;
          beamColor = p.caution;
          sparkFlash = 1;
          const bay = revitBays.get(le.revit);
          spark.position
            .copy(bay ? bay.gatePass : new THREE.Vector3(GX, HOST_Y, 0))
            .setY(HOST_Y + 0.45);
          sparkMat.color.setHex(p.caution);
        }
        if (
          (le.action === "CompleteInRevit" && leOp?.kind === "write") ||
          le.action === "HostRecover"
        )
          lampFlash = 1;
      }

      // Actor docks: lit and feeding only on the step this actor acted, or while it owns an op a healthy Revit is moving.
      for (const aId of actorIds) {
        const d = docks.get(aId)!;
        const owns = opSlotIds.some((slot) => {
          const op = s.ops[slot];
          return (
            op &&
            op.actor === aId &&
            (op.stage === "queued" || op.stage === "in_revit") &&
            !isRevitDamaged(s.revitPhase[op.revit] ?? "ready")
          );
        });
        const actedNow = le?.actor === aId;
        d.lit = actedNow || owns;
        d.track.active = freshEvent && actedNow && !settle;
        d.ringMat.opacity = d.lit ? 0.9 : 0.16;
        d.arrowMat.opacity = actedNow ? 0.95 : 0.16;
      }

      for (const jobId of offJobIds) {
        const ot = offTracks.get(jobId);
        if (ot)
          ot.active =
            freshEvent && !settle && le?.detail === jobId && s.offThread[jobId] === "running";
      }

      // Revit bays
      for (const rId of revitIds) {
        const bay = revitBays.get(rId)!;
        bay.phase = s.revitPhase[rId] ?? "ready";
        bay.inc = s.revitInc[rId] ?? 1;
        const queue = s.revitQueue[rId] ?? [];
        bay.queueLen = queue.length;
        const dmg = isRevitDamaged(bay.phase);
        const crashed = bay.phase === "crashed";

        bay.dialog.visible = bay.phase === "modal";
        if (settle) bay.dialog.position.y = bay.dialog.visible ? 1.15 : 3.6;
        if (settle) bay.ram.position.y = ramHeight(bay.phase);
        bay.lockRing.visible = bay.phase === "hung";
        bay.cageLineMat.color.setHex(dmg ? p.alarm : bay.phase === "busy" ? p.host : p.edge);
        bay.cageGlassMat.color.setHex(dmg ? p.alarm : p.edge);
        bay.cageGlassMat.opacity = dmg ? 0.13 : 0.035;
        const pistonColor = dmg ? p.alarm : bay.phase === "busy" ? p.host : p.slabAlt;
        for (const m of bay.pistonMats) m.color.setHex(pistonColor);
        for (const m of bay.rimMats) m.color.setHex(crashed ? p.recess : p.slab);
        bay.stallMats.forEach((m, i) =>
          m.color.setHex(i < queue.length ? (dmg ? p.recess : p.slab) : p.slabAlt),
        );

        // Crashed: the piston rig collapses and the recessed floor fractures.
        bay.pistonRig.rotation.z = crashed ? -0.32 : 0;
        bay.pistonRig.position.y = crashed ? BAY_Y - 0.12 : BAY_Y;
        bay.shards.forEach((sh, i) => {
          sh.mat.color.setHex(crashed ? p.alarm : p.recess);
          sh.group.position.copy(sh.home);
          sh.group.rotation.set(0, 0, 0);
          if (crashed) {
            sh.group.position.y -= 0.06 + 0.05 * (i % 2);
            sh.group.rotation.set(
              [0.05, -0.07, 0.04][i]!,
              [0.03, -0.05, 0.06][i]!,
              [-0.06, 0.08, -0.05][i]!,
            );
          }
        });

        bay.queueTrack.active =
          freshEvent &&
          !settle &&
          !dmg &&
          le?.revit === rId &&
          (le.action.startsWith("Enqueue") ||
            le.action === "ApproveHeldAct" ||
            le.action === "DispatchToRevit");
        bay.queueTrack.tubeMat.color.setHex(dmg ? p.alarm : p.edgeSoft);

        const openDocs = docIds.filter((id) => s.docs[id]?.open && s.docs[id]?.revit === rId);
        openDocs.forEach((id, index) => {
          const dv = docVisuals.get(id)!;
          dv.group.position.set(
            BX + 0.78 + distributeZ(index, openDocs.length, 1.69),
            BAY_Y,
            bay.z,
          );
          dv.activeTab.visible = s.activeDoc?.[rId] === id;
          partAnchors.set(`doc-${id}`, dv.group.position.clone().setY(BAY_Y + 0.54));
        });
      }

      // The capped sheet stack uses the document's epoch and digest. The clip marks staged Work.
      for (const docId of docIds) {
        const doc = s.docs[docId];
        const dv = docVisuals.get(docId);
        if (!doc || !dv) continue;
        dv.group.visible = doc.open;
        if (!doc.open) partAnchors.delete(`doc-${docId}`);
        setFolioSheets(dv, 1 + doc.epoch + doc.digest);
        const w = s.work[docId];
        dv.clip.visible = Boolean(w?.staged);
        dv.clipMat.color.setHex(p.caution);
        dv.clipMat.emissive.setHex(p.caution);
        dv.clipCapMat.color.setHex(s.actors[w?.owner ?? ""]?.role === "pea" ? p.pea : p.caution);
        dv.coverMat.color.setHex(doc.role === "sandbox" ? p.pea : p.paper);
        dv.damageMat.opacity = doc.sandboxDirty ? 0.9 : 0;
      }

      // Operation capsules: monotonic op.seq + real waypoints
      for (const slotId of opSlotIds) {
        const op = s.ops[slotId];
        const pt = tickets.get(slotId)!;
        const tv = pt.visual;
        if (!op || op.stage === "empty") {
          tv.group.visible = false;
          pt.lastSeq = -1;
          pt.lastStage = "empty";
          continue;
        }
        tv.group.visible = true;
        const isPreview = op.kind === "preview";
        const isCartridge = op.kind !== "read";
        tv.cartridge.visible = isCartridge;
        tv.cartridge.scale.y = isPreview ? 0.42 : 1;
        tv.wafer.visible = !isCartridge;
        tv.bodyMat.transparent = isPreview;
        tv.bodyMat.opacity = isPreview ? 0.62 : 1;

        const isPea = s.actors[op.actor]?.role === "pea";
        const damaged = !op.validAtApply || isMisrouted(op) || op.leakedMain || op.landed > 1;
        const terminalSuccess = op.stage === "committed" || op.stage === "previewed";
        let color = isPea && !isPreview ? p.pea : p.host;
        if (isRefused(op.stage)) color = p.caution;
        if (op.stage === "cancelled" || op.stage === "abandoned") color = p.alarm;
        if (terminalSuccess) color = p.done;
        if (damaged) color = p.alarm;
        tv.bodyMat.color.setHex(color);
        tv.ringMat.color.setHex(
          damaged
            ? p.alarm
            : op.stage === "held_for_human"
              ? p.caution
              : isPreview
                ? p.host
                : p.edge,
        );
        tv.ringMat.emissive.setHex(damaged ? p.alarm : p.caution);
        tv.ringMat.emissiveIntensity = damaged ? 0.52 : op.stage === "held_for_human" ? 0.3 : 0;

        const bay = revitBays.get(op.revit);
        const slotNum = Number(slotId);
        const isFreshOp = op.seq !== pt.lastSeq;
        const stageChanged = op.stage !== pt.lastStage;

        let dest = new THREE.Vector3(-0.6, HOST_Y, 0);
        if (op.stage === "queued" && bay) {
          const qIdx = Math.max(0, (s.revitQueue[bay.id] ?? []).indexOf(slotNum));
          dest = new THREE.Vector3(STALL_X[Math.min(qIdx, STALL_X.length - 1)]!, FLOOR_Y, bay.z);
        } else if (op.stage === "in_revit" && bay) {
          dest = execPoint(bay);
        } else if (op.stage === "previewed" && bay) {
          dest = new THREE.Vector3(
            BX - 1.05 + ((slotNum - 1) % 3) * 0.64,
            BAY_Y,
            bay.z + (slotNum <= 3 ? 0.94 : -0.94),
          );
        } else if (op.stage === "committed" && bay) {
          const dv = docVisuals.get(op.appliedDoc);
          dest = dv?.group.visible
            ? dv.group.position
                .clone()
                .add(new THREE.Vector3((((slotNum - 1) % 3) - 1) * 0.43, dv.topY, 0.11))
            : execPoint(bay);
        } else if (op.stage === "held_for_human") {
          dest = holdSeats.get(slotId)!;
        } else if (isRefused(op.stage)) {
          dest = new THREE.Vector3(
            binAnchor.x + ((slotNum % 3) - 1) * 0.42,
            binAnchor.y,
            binAnchor.z + ((slotNum % 2) - 0.5) * 0.4,
          );
        } else if (bay) {
          dest = new THREE.Vector3(STALL_X[2]! - 0.1 + (slotNum % 3) * 0.55, 0.02, bay.z - 1.25);
        }

        const lanePath = (to: THREE.Vector3) => {
          if (op.stage === "held_for_human") return [to];
          if (!bay) return [to];
          if (op.stage === "in_revit" || op.stage === "committed")
            return [rampFoot(bay), entryPoint(bay), execPoint(bay), to];
          return [rampFoot(bay), to];
        };
        const fencePath = (to: THREE.Vector3) => [
          (bay ? bay.gatePass : new THREE.Vector3(GX, HOST_Y, 0)).clone(),
          new THREE.Vector3(chuteX, HOST_Y, chuteZ0 - 0.3),
          new THREE.Vector3(chuteX, HOST_Y - 0.02, chuteZ0),
          to,
        ];

        if (isFreshOp) {
          // Spawn at the sender's dock so recycled slots never glide backward.
          const dock = docks.get(op.actor);
          const start = dock
            ? new THREE.Vector3(dock.anchor.x + 0.9, 0.5, dock.anchor.z)
            : new THREE.Vector3(-7.6, 0.5, 0);
          tv.group.position.copy(start);
          const hostEntry = new THREE.Vector3(-2.6, HOST_Y, start.z * 0.38);
          const hostMid = new THREE.Vector3(-0.6, HOST_Y, start.z * 0.38);
          const gatePt = bay ? bay.gatePass.clone() : new THREE.Vector3(GX, HOST_Y, 0);
          pt.waypoints = isRefused(op.stage)
            ? [hostEntry, hostMid, ...fencePath(dest)]
            : [hostEntry, hostMid, gatePt, ...lanePath(dest)];
          pt.wpIndex = 0;
        } else if (stageChanged) {
          if (isRefused(op.stage)) pt.waypoints = fencePath(dest);
          else if (op.stage === "in_revit" && bay) pt.waypoints = [entryPoint(bay), dest];
          else pt.waypoints = [dest];
          pt.wpIndex = 0;
        } else if (pt.waypoints.length > 0) {
          pt.waypoints[pt.waypoints.length - 1] = dest;
        }
        if (stageChanged || isFreshOp) {
          pt.arrival = terminalSuccess
            ? { color: damaged ? p.alarm : p.done }
            : isRefused(op.stage)
              ? { color: p.caution }
              : null;
        }

        if (settle) {
          tv.group.position.copy(dest);
          pt.waypoints = [];
          if (freshEvent && pt.arrival && (stageChanged || isFreshOp))
            pulse(dest, pt.arrival.color);
          pt.arrival = null;
        } else if (!pt.waypoints.length) {
          tv.group.position.copy(dest);
        }
        pt.lastSeq = op.seq;
        pt.lastStage = op.stage;
      }
      primed = true;
    },
    tick(
      _motionTimeSec: number,
      _wallTimeSec: number,
      elapsed: number,
      paused: boolean,
      p: ThemePalette,
    ) {
      motionPaused = paused;
      const dt = paused ? 0 : elapsed;
      trackTime = Math.max(0, trackTime - dt);
      for (const track of tracks) {
        if (!trackTime) track.active = false;
        tickTrack(track, (1 - trackTime) * 2);
      }
      for (const module of consumerModules.values()) {
        if (module.fault) module.mat.emissiveIntensity = 0.25 + module.flash * 0.9;
        module.flash = Math.max(0, module.flash - dt * 1.5);
      }

      drum.rotation.y += (targetDrumAngle - drum.rotation.y) * Math.min(1, dt * 5);

      // Motion time freezes on pause. A manually stepped state seats immediately.
      beamFlash = Math.max(0, beamFlash - dt * 1.4);
      lampFlash = Math.max(0, lampFlash - dt * 0.9);
      sparkFlash = Math.max(0, sparkFlash - dt * 1.6);
      beamMat.color.setHex(beamFlash > 0 ? beamColor : p.host);
      beamMat.opacity = 0.05 + beamFlash * 0.3;
      scanBarMat.color.setHex(beamColor);
      scanBarMat.opacity = beamFlash > 0 ? 0.9 * beamFlash : 0;
      scanBar.position.y = HOST_Y + 0.05 + beamFlash * (gateTop - 0.55 - HOST_Y);
      lampMat.emissiveIntensity = lampFlash * 1.6;
      spark.visible = sparkFlash > 0;
      sparkMat.opacity = sparkFlash;
      spark.scale.setScalar(0.6 + (1 - sparkFlash) * 0.9);
      for (const pu of pulses) tickPulse(pu, dt);

      for (const bay of revitBays.values()) {
        bay.ram.position.y += (ramHeight(bay.phase) - bay.ram.position.y) * Math.min(1, dt * 12);
        if (bay.dialog.visible) {
          bay.dialog.position.y += (1.15 - bay.dialog.position.y) * Math.min(1, dt * 14);
          bay.dialogMat.emissive.setHex(p.alarm);
          bay.dialogMat.emissiveIntensity = 0.35;
        } else {
          bay.dialog.position.y = 3.6;
        }
      }

      // Tickets glide along their waypoints; arriving at a commit or refusal fires its pulse once.
      if (paused) return;
      const step = 12 * dt;
      for (const pt of tickets.values()) {
        if (!pt.visual.group.visible || pt.waypoints.length === 0) continue;
        const target = pt.waypoints[Math.min(pt.wpIndex, pt.waypoints.length - 1)]!;
        const pos = pt.visual.group.position;
        if (pos.distanceTo(target) <= step) {
          pos.copy(target);
          if (pt.wpIndex < pt.waypoints.length - 1) pt.wpIndex++;
          else {
            if (pt.arrival) pulse(pos, pt.arrival.color);
            pt.arrival = null;
            pt.waypoints = [];
          }
        } else {
          pos.addScaledVector(target.clone().sub(pos).normalize(), step);
        }
      }
    },
    getLabels(): PickableInfo[] {
      const s = latestState;
      const ops = Object.values(s.ops);
      const refusedCount = ops.filter((o) => isRefused(o.stage)).length;
      const heldCount = ops.filter((o) => o.stage === "held_for_human").length;
      const landed = Object.values(s.receipts).filter((r) => r === "landed").length;
      const runningJobs = Object.entries(s.offThread)
        .filter(([, v]) => v === "running")
        .map(([k]) => nameJob(k));
      const sources = s.sources ?? [];
      const visionCount = sources.filter((edge) => edge.maturity === "vision").length;
      const out: ToneInfo[] = [
        {
          id: "host-kernel",
          kind: "host",
          label: "Pe.Host Kernel",
          sublabel: s.hostPhase === "up" ? `Online · snapshot ${s.cutRev}` : "Restarting",
          tone: s.hostPhase === "up" ? "host" : "alarm",
          priority: 2,
          worldPos: partAnchors.get("host-kernel")!.toArray(),
        },
        {
          id: "fence-gate",
          kind: "gate",
          label: "OpenFence Gate",
          sublabel: violated.length
            ? `Broken: ${violated.join(", ")}`
            : evalErrors.length
              ? "Check could not evaluate"
              : "Checking every op's target",
          tone: violated.length ? "alarm" : evalErrors.length ? "caution" : "host",
          priority: violated.length ? 0 : 2,
          worldPos: partAnchors.get("fence-gate")!.toArray(),
        },
        {
          id: "journal-drum",
          kind: "journal",
          label: "Action Journal",
          sublabel: `${landed} receipt${landed === 1 ? "" : "s"} landed`,
          tone: "host",
          priority: 3,
          worldPos: partAnchors.get("journal-drum")!.toArray(),
        },
        {
          id: "offthread-bay",
          kind: "offthread",
          label: "Off-Revit Compute",
          sublabel: runningJobs.length ? `Running ${runningJobs.join(", ")}` : "Idle",
          tone: runningJobs.length ? "host" : "",
          priority: 3,
          worldPos: partAnchors.get("offthread-bay")!.toArray(),
        },
        {
          id: holdId,
          kind: "hold",
          label: "Human Hold",
          sublabel: heldCount ? `${heldCount} awaiting you` : "Clear",
          tone: heldCount ? "caution" : "",
          priority: heldCount ? 1 : 4,
          worldPos: partAnchors.get(holdId)!.toArray(),
        },
        {
          id: sourceRailId,
          kind: "source",
          label: "Source Rail",
          sublabel: `${sources.length - visionCount} live · ${visionCount} vision`,
          tone: visionCount ? "caution" : "host",
          priority: 3,
          worldPos: sourceRailAnchor.toArray(),
        },
      ];
      if (consumerIds.length) {
        const fault = [...consumerModules.values()].some((module) => module.fault);
        const synced = consumerIds.filter((id) => s.consumers[id]?.cut === s.cutRev).length;
        out.push({
          id: consumersId,
          kind: "consumer",
          label: "Consumers",
          sublabel: fault
            ? "Inconsistent cuts"
            : `${synced}/${consumerIds.length} on cut ${s.cutRev}`,
          tone: fault ? "alarm" : synced === consumerIds.length ? "done" : "",
          priority: fault ? 0 : 3,
          worldPos: partAnchors.get(consumersId)!.toArray(),
        });
      }
      if (refusedCount > 0) {
        out.push({
          id: "fence-bin",
          kind: "gate",
          label: "Refused Chute",
          sublabel: `${refusedCount} op${refusedCount === 1 ? "" : "s"} refused`,
          tone: "caution",
          priority: 4,
          worldPos: partAnchors.get("fence-bin")!.toArray(),
        });
      }

      for (const aId of actorIds) {
        const d = docks.get(aId)!;
        const inFlight = ops.filter(
          (o) => o.actor === aId && (o.stage === "queued" || o.stage === "in_revit"),
        ).length;
        out.push({
          id: `actor-${aId}`,
          kind: "actor",
          label: nameActor(aId),
          sublabel:
            s.lastEvent?.actor === aId
              ? "Acting now"
              : inFlight
                ? `${inFlight} op${inFlight === 1 ? "" : "s"} in flight`
                : "Idle",
          tone: d.lit ? (s.actors[aId]?.role === "pea" ? "pea" : "host") : "",
          priority: 3,
          worldPos: d.anchor.toArray(),
        });
      }

      for (const rId of revitIds) {
        const bay = revitBays.get(rId)!;
        const dmg = isRevitDamaged(bay.phase);
        const queued = bay.queueLen ? `${bay.queueLen} queued` : "queue empty";
        out.push({
          id: `revit-${rId}`,
          kind: "revit",
          label: nameRevit(rId),
          sublabel: `${PHASE_WORDS[bay.phase] ?? bay.phase} · ${queued}${bay.inc > 1 ? ` · restart ${bay.inc - 1}` : ""}`,
          tone: dmg ? "alarm" : bay.phase === "busy" ? "host" : "",
          priority: dmg ? 0 : 1,
          worldPos: bay.anchor.toArray(),
        });
      }
      for (const [docId, doc] of Object.entries(s.docs)) {
        const anchor = partAnchors.get(`doc-${docId}`);
        if (!doc.open || !anchor) continue;
        const active = s.activeDoc?.[doc.revit] === docId;
        const w = s.work[docId];
        out.push({
          id: `doc-${docId}`,
          kind: "doc",
          label: nameDoc(docId),
          sublabel: [
            active ? "Active tab" : "",
            doc.isModified ? "modified" : "",
            w?.staged ? `v${w.version} staged` : "",
          ]
            .filter(Boolean)
            .join(" · "),
          tone: active ? "host" : "",
          priority: 4,
          worldPos: anchor.toArray(),
        });
      }
      for (const [slot, op] of Object.entries(s.ops)) {
        if (!isMisrouted(op)) continue;
        out.push({
          id: `op-${slot}`,
          kind: "op",
          label: "Wrong document",
          sublabel: `Op #${op.seq} · ${nameDoc(op.appliedDoc)}`,
          tone: "alarm",
          priority: 0,
          worldPos: tickets
            .get(slot)!
            .visual.group.position.clone()
            .add(new THREE.Vector3(0, 0.75, 0))
            .toArray(),
        });
      }
      return out;
    },
    getPartPosition(partId: string) {
      if (partId.startsWith("op-")) {
        const ticket = tickets.get(partId.slice(3))?.visual.group;
        return ticket?.visible ? ticket.position.clone() : null;
      }
      return partAnchors.get(partId)?.clone() ?? null;
    },
    dispose() {
      disposeMeshes(root);
    },
  };
}
