import * as THREE from "three";

export function tagPickable(obj: THREE.Object3D, partId: string) {
  obj.traverse((child) => {
    child.userData.partId = partId;
  });
}

/** Architectural mass with crisp Revit-style drafting edges. */
export function makeArchBox(
  w: number,
  h: number,
  d: number,
  color: number,
  edgeColor: number,
  opts?: { opacity?: number; roughness?: number; metalness?: number; partId?: string },
): {
  group: THREE.Group;
  mesh: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  edges: THREE.LineSegments;
} {
  const group = new THREE.Group();
  const geo = new THREE.BoxGeometry(w, h, d);
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: opts?.roughness ?? 0.78,
    metalness: opts?.metalness ?? 0.06,
    transparent: (opts?.opacity ?? 1) < 1,
    opacity: opts?.opacity ?? 1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = (opts?.opacity ?? 1) >= 0.85;
  mesh.receiveShadow = true;
  group.add(mesh);

  const edgeGeo = new THREE.EdgesGeometry(geo);
  const edgeMat = new THREE.LineBasicMaterial({
    color: edgeColor,
    transparent: true,
    opacity: (opts?.opacity ?? 1) < 1 ? 0.45 : 0.72,
  });
  const edges = new THREE.LineSegments(edgeGeo, edgeMat);
  group.add(edges);

  if (opts?.partId) tagPickable(group, opts.partId);
  return { group, mesh, mat, edges };
}

/** Architectural cylinder (journal drum, rotunda tower, API piston). */
export function makeArchCylinder(
  rTop: number,
  rBot: number,
  h: number,
  segs: number,
  color: number,
  edgeColor: number,
  opts?: { opacity?: number; partId?: string; roughness?: number; metalness?: number },
): { group: THREE.Group; mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial } {
  const group = new THREE.Group();
  const geo = new THREE.CylinderGeometry(rTop, rBot, h, segs);
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: opts?.roughness ?? 0.65,
    metalness: opts?.metalness ?? 0.14,
    transparent: (opts?.opacity ?? 1) < 1,
    opacity: opts?.opacity ?? 1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);

  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(geo, 22),
    new THREE.LineBasicMaterial({ color: edgeColor, transparent: true, opacity: 0.65 }),
  );
  group.add(edges);

  if (opts?.partId) tagPickable(group, opts.partId);
  return { group, mesh, mat };
}

/** Translucent quarantine frame around a hostile Revit bay. */
export function makeIsolationCage(
  w: number,
  h: number,
  d: number,
  edgeColor: number,
  partId: string,
): { group: THREE.Group; lineMat: THREE.LineBasicMaterial; glassMat: THREE.MeshStandardMaterial } {
  const group = new THREE.Group();
  const geo = new THREE.BoxGeometry(w, h, d);
  const glassMat = new THREE.MeshStandardMaterial({
    color: edgeColor,
    transparent: true,
    opacity: 0.045,
    roughness: 0.25,
    metalness: 0.1,
    depthWrite: false,
  });
  const glass = new THREE.Mesh(geo, glassMat);
  group.add(glass);

  const lineMat = new THREE.LineBasicMaterial({
    color: edgeColor,
    transparent: true,
    opacity: 0.55,
  });
  const frame = new THREE.LineSegments(new THREE.EdgesGeometry(geo), lineMat);
  group.add(frame);

  tagPickable(group, partId);
  return { group, lineMat, glassMat };
}

/** Conveyor / bridge rail connecting two 3D points with animated chevron beads. */
export interface AnimatedTrack {
  group: THREE.Group;
  curve: THREE.CatmullRomCurve3;
  beads: THREE.Mesh[];
  beadMat: THREE.MeshStandardMaterial;
  tubeMat: THREE.MeshStandardMaterial;
  speed: number;
  active: boolean;
}

export function makeTrack(
  points: THREE.Vector3[],
  tubeColor: number,
  beadColor: number,
  opts?: { radius?: number; beadCount?: number; speed?: number; partId?: string },
): AnimatedTrack {
  const group = new THREE.Group();
  const curve = new THREE.CatmullRomCurve3(points);
  const tubeGeo = new THREE.TubeGeometry(curve, 32, opts?.radius ?? 0.055, 8, false);
  const tubeMat = new THREE.MeshStandardMaterial({
    color: tubeColor,
    roughness: 0.7,
    metalness: 0.18,
    transparent: true,
    opacity: 0.72,
  });
  const tube = new THREE.Mesh(tubeGeo, tubeMat);
  tube.receiveShadow = true;
  group.add(tube);

  const beadCount = opts?.beadCount ?? 4;
  const beadGeo = new THREE.BoxGeometry(0.18, 0.12, 0.18);
  const beadMat = new THREE.MeshStandardMaterial({
    color: beadColor,
    roughness: 0.45,
    metalness: 0.1,
    emissive: beadColor,
    emissiveIntensity: 0.18,
  });
  const beads: THREE.Mesh[] = [];
  for (let i = 0; i < beadCount; i++) {
    const b = new THREE.Mesh(beadGeo, beadMat);
    b.castShadow = true;
    group.add(b);
    beads.push(b);
  }

  if (opts?.partId) tagPickable(group, opts.partId);
  return {
    group,
    curve,
    beads,
    beadMat,
    tubeMat,
    speed: opts?.speed ?? 0.28,
    active: true,
  };
}

/** Update sliding beads along an AnimatedTrack. */
export function tickTrack(track: AnimatedTrack, timeSec: number) {
  const n = track.beads.length;
  for (let i = 0; i < n; i++) {
    const b = track.beads[i]!;
    b.visible = track.active;
    if (!track.active) continue;
    const t = (((timeSec * track.speed + i / n) % 1) + 1) % 1;
    const pos = track.curve.getPointAt(t);
    const tan = track.curve.getTangentAt(t);
    b.position.copy(pos);
    b.lookAt(pos.clone().add(tan));
  }
}

/** Square-section member spanning two points (bridge column, truss diagonal, chord). */
export function makeStrut(
  a: THREE.Vector3,
  b: THREE.Vector3,
  thickness: number,
  color: number,
  edgeColor: number,
  partId?: string,
): THREE.Group {
  const { group } = makeArchBox(
    thickness,
    a.distanceTo(b),
    thickness,
    color,
    edgeColor,
    partId ? { partId } : undefined,
  );
  group.position.copy(a).lerp(b, 0.5);
  group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
  return group;
}

/** Flat drafting plate carrying a crisp numeral, lying face-up. */
export function makeGlyphPlate(
  text: string,
  size: number,
  inkCss: string,
): { mesh: THREE.Mesh; setInk(css: string): void } {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const g = canvas.getContext("2d")!;
  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 4;
  const setInk = (css: string) => {
    g.clearRect(0, 0, 128, 128);
    g.fillStyle = css;
    g.font = `700 ${Math.min(96, 180 / text.length)}px "IBM Plex Mono", ui-monospace, monospace`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, 64, 70);
    tex.needsUpdate = true;
  };
  setInk(inkCss);
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
  mesh.rotation.x = -Math.PI / 2;
  return { mesh, setInk };
}

/** Expanding ring marking an arrival on the scene's motion clock. */
export interface Pulse {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  age: number;
}

export function makePulse(): Pulse {
  const mat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.42, 32), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.visible = false;
  return { mesh, mat, age: 1 };
}

export function firePulse(p: Pulse, at: THREE.Vector3, color: number) {
  p.mesh.position.copy(at);
  p.mat.color.setHex(color);
  p.age = 0;
  p.mesh.scale.setScalar(1);
  p.mat.opacity = 0.85;
  p.mesh.visible = true;
}

export function tickPulse(p: Pulse, dt: number, life = 0.75) {
  if (!p.mesh.visible) return;
  p.age += dt / life;
  if (p.age >= 1) {
    p.mesh.visible = false;
    return;
  }
  p.mesh.scale.setScalar(1 + p.age * 2.2);
  p.mat.opacity = 0.85 * (1 - p.age);
}

/**
 * Operation capsule. Reads are a flat wafer disc; writes are a tall cartridge wearing an OpenFence collar.
 * Group origin sits at the capsule's base so waypoints are surface heights.
 */
export interface TicketVisual {
  group: THREE.Group;
  wafer: THREE.Group;
  cartridge: THREE.Group;
  bodyMat: THREE.MeshStandardMaterial;
  ringMat: THREE.MeshStandardMaterial;
}

export function makeTicketVisual(edgeColor: number): TicketVisual {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({
    color: edgeColor,
    roughness: 0.4,
    metalness: 0.18,
  });
  const ringMat = new THREE.MeshStandardMaterial({
    color: edgeColor,
    roughness: 0.35,
    metalness: 0.35,
  });
  const edgeMat = new THREE.LineBasicMaterial({
    color: edgeColor,
    transparent: true,
    opacity: 0.7,
  });
  const solid = (geo: THREE.BufferGeometry, mat: THREE.Material, y: number): THREE.Object3D[] => {
    const m = new THREE.Mesh(geo, mat);
    m.position.y = y;
    m.castShadow = true;
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), edgeMat);
    e.position.y = y;
    return [m, e];
  };

  const wafer = new THREE.Group();
  wafer.add(...solid(new THREE.CylinderGeometry(0.3, 0.3, 0.08, 28), bodyMat, 0.04));
  wafer.add(...solid(new THREE.CylinderGeometry(0.12, 0.12, 0.03, 20), ringMat, 0.095));
  group.add(wafer);

  const cartridge = new THREE.Group();
  cartridge.add(...solid(new THREE.CylinderGeometry(0.17, 0.17, 0.56, 18), bodyMat, 0.28));
  cartridge.add(...solid(new THREE.CylinderGeometry(0.12, 0.17, 0.08, 18), ringMat, 0.6));
  const collar = new THREE.Mesh(new THREE.TorusGeometry(0.205, 0.045, 10, 28), ringMat);
  collar.rotation.x = Math.PI / 2;
  collar.position.y = 0.36;
  cartridge.add(collar);
  group.add(cartridge);

  group.visible = false;
  return { group, wafer, cartridge, bodyMat, ringMat };
}

/**
 * Document folio on a stand: a stack of drawing sheets (one per Save-As epoch plus revision, capped)
 * under a cover sheet, and an amber binder clip while Work is staged against it.
 */
const FOLIO_MAX_SHEETS = 5;

export interface DocVisual {
  group: THREE.Group;
  sheets: THREE.Mesh[];
  coverMat: THREE.MeshStandardMaterial;
  clip: THREE.Group;
  clipMat: THREE.MeshStandardMaterial;
  clipCapMat: THREE.MeshStandardMaterial;
  damageMat: THREE.MeshBasicMaterial;
  activeTab: THREE.Group;
  topY: number;
}

export function makeDocVisual(
  pal: { paper: number; slab: number; edge: number; caution: number; alarm: number },
  partId: string,
  activeTabColor?: number,
): DocVisual {
  const group = new THREE.Group();
  const W = 1.25;
  const D = 0.9;
  const stand = makeArchBox(W + 0.18, 0.1, D + 0.18, pal.slab, pal.edge);
  stand.group.position.y = 0.05;
  group.add(stand.group);
  const activeTab = new THREE.Group();
  if (activeTabColor !== undefined) {
    const bar = makeArchBox(W + 0.12, 0.045, 0.14, activeTabColor, activeTabColor);
    bar.group.position.set(0, 0.025, D / 2 + 0.15);
    activeTab.add(bar.group);
  }
  activeTab.visible = false;
  group.add(activeTab);

  const sheetGeo = new THREE.BoxGeometry(W, 0.035, D);
  const sheetEdge = new THREE.EdgesGeometry(sheetGeo);
  const edgeMat = new THREE.LineBasicMaterial({ color: pal.edge, transparent: true, opacity: 0.8 });
  const sheetMat = new THREE.MeshStandardMaterial({ color: pal.paper, roughness: 0.92 });
  const coverMat = new THREE.MeshStandardMaterial({ color: pal.paper, roughness: 0.85 });
  const sheets: THREE.Mesh[] = [];
  for (let i = 0; i < FOLIO_MAX_SHEETS; i++) {
    const m = new THREE.Mesh(sheetGeo, i === 0 ? coverMat : sheetMat);
    m.castShadow = true;
    m.receiveShadow = true;
    m.add(new THREE.LineSegments(sheetEdge, edgeMat));
    group.add(m);
    sheets.push(m);
  }
  // Title-block stripe on the cover sheet: the drafting-sheet cue.
  const stripe = new THREE.Mesh(
    new THREE.BoxGeometry(0.07, 0.006, D * 0.86),
    new THREE.MeshBasicMaterial({ color: pal.edge }),
  );
  stripe.position.set(W / 2 - 0.13, 0.02, 0);
  sheets[0]!.add(stripe);

  // Binder clip: amber means staged Work; the cap turns Pea green when a Pea owns that Work.
  const clipMat = new THREE.MeshStandardMaterial({
    color: pal.caution,
    roughness: 0.35,
    metalness: 0.3,
    emissive: pal.caution,
    emissiveIntensity: 0.25,
  });
  const clipCapMat = new THREE.MeshStandardMaterial({ color: pal.caution, roughness: 0.4 });
  const clip = new THREE.Group();
  const jaw = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.15, 0.2), clipMat);
  jaw.castShadow = true;
  clip.add(jaw);
  const cap = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.05, 0.08), clipCapMat);
  cap.position.set(0, 0.1, 0.04);
  clip.add(cap);
  for (const sx of [-0.15, 0.15]) {
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.018, 6, 14, Math.PI), clipMat);
    handle.position.set(sx, 0.09, -0.1);
    handle.rotation.set(-0.6, 0, 0);
    clip.add(handle);
  }
  group.add(clip);

  // Damage halo when a mutant leaks Pea's sandbox edits into this document.
  const damageMat = new THREE.MeshBasicMaterial({
    color: pal.alarm,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
  });
  const damageRing = new THREE.Mesh(new THREE.RingGeometry(0.86, 1.02, 36), damageMat);
  damageRing.rotation.x = -Math.PI / 2;
  damageRing.position.y = 0.012;
  group.add(damageRing);

  tagPickable(group, partId);
  const dv: DocVisual = {
    group,
    sheets,
    coverMat,
    clip,
    clipMat,
    clipCapMat,
    damageMat,
    activeTab,
    topY: 0,
  };
  setFolioSheets(dv, 1);
  return dv;
}

/** Restack a folio to `count` sheets (cover on top) and seat the clip on the cover's back edge. */
export function setFolioSheets(dv: DocVisual, count: number) {
  const n = Math.max(1, Math.min(FOLIO_MAX_SHEETS, count));
  const layer = (k: number) => new THREE.Vector3(-0.04 * k, 0.12 + 0.045 * k, 0.035 * k);
  dv.sheets.forEach((s, i) => {
    s.visible = i < n;
    if (i > 0 && i < n) s.position.copy(layer(i - 1));
  });
  dv.sheets[0]!.position.copy(layer(n - 1));
  dv.topY = layer(n - 1).y + 0.02;
  dv.clip.position.set(dv.sheets[0]!.position.x, dv.topY + 0.03, dv.sheets[0]!.position.z - 0.43);
}
