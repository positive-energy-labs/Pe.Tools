import { subjectName } from "./words.ts";
import { elementLabeler } from "./element-label.ts";
import type { DuctInferenceGrade } from "@pe/ducts-contract/duct-systems/ducts-pricing-read";
import type { DuctsDesign } from "@pe/ducts-contract/system-work";
import { endOf, pairKey } from "@pe/ducts-contract/finding-key.neutral";
import { cells } from "./geometry.ts";
import type { Capture } from "./capture.ts";
import { isVacant, peerTarget } from "./kernel/inferred-joins.ts";
import type { DuctSnapshot } from "./types.ts";

type Node = DuctSnapshot["nodes"][number];
type Segment = DuctSnapshot["segments"][number];
type Element = Node | Segment;
type Group = DuctSnapshot["groups"][number];

export interface InferredJoint {
  id: string;
  a: string;
  b: string;
  kind: "joined-by-proximity";
  gapIn: number;
  grade: DuctInferenceGrade;
}
export interface InferredTap {
  id: string;
  a: string;
  segment: number;
  kind: "tap-by-proximity";
  gapIn: number;
  at: number;
  point: number[];
  grade: DuctInferenceGrade;
}
export interface InferredInline {
  id: string;
  node: number;
  segment: number;
  kind: "inline-by-inference";
  ports: [string, string];
  grade: DuctInferenceGrade;
}
export const INFERRED_KINDS = new Set([
  "joined-by-proximity",
  "tap-by-proximity",
  "inline-by-inference",
  "near-miss-across-classifications",
  "out-of-phase",
]);
export interface ProximityFinding {
  id: string;
  kind:
    | InferredJoint["kind"]
    | InferredTap["kind"]
    | InferredInline["kind"]
    | "loop-by-inference"
    | "near-miss-across-classifications"
    | "missed-join"
    | "out-of-phase";
  elementIds: number[];
  note: string;
  grade: DuctInferenceGrade | null;
  connectors?: [string, string];
  gapIn?: number;
}
export interface Inference {
  joints: InferredJoint[];
  taps: InferredTap[];
  inline: InferredInline[];
  findings: ProximityFinding[];
}

export const byUniqueId = (a: { uniqueId: string }, b: { uniqueId: string }) =>
  a.uniqueId < b.uniqueId ? -1 : a.uniqueId > b.uniqueId ? 1 : 0;
const key = (id: number, index: number) => `${id}:${index}`;
const parse = (k: string) => {
  const [id, index] = k.split(":").map(Number);
  return { elementId: id!, connector: index! };
};
const dist = (p: number[], q: number[]) => Math.hypot(...p.map((v, k) => v - q[k]!));
const sub = (p: number[], q: number[]) => p.map((v, k) => v - q[k]!);
const add = (p: number[], q: number[], by = 1) => p.map((v, k) => v + q[k]! * by);
const dot = (p: number[], q: number[]) => p.reduce((s, v, k) => s + v * q[k]!, 0);
const unit = (p: number[]) => {
  const n = Math.hypot(...p);
  return n < 1e-9 ? null : p.map((v) => v / n);
};
const classOf = (v: string | null | undefined) => {
  const c = v?.replace(/\s+/g, "");
  return c && !c.startsWith("Undefined") ? c : null;
};
const segmentClass = (s: Segment) =>
  s.connectors.map((c) => classOf(c.classification)).find((c) => c != null) ??
  classOf(s.classification);

export const FACE_TOL_IN = 2;
export const MISSED_JOIN_MAX_IN = 12;
export const CAP_THICKNESS_IN = 1;
const AXIS_COS = 0.7;
const ACROSS_COS = Math.sqrt(1 - AXIS_COS ** 2);
const ALONG_COS = 0.95;
export const NEAR_MISS_GAP_IN = 1;
export const NEAR_MISS_CENTRED_IN = 0.5;
export const NEAR_MISS_OPPOSED_COS = 0.9;
export const THROUGH_IN = 1;

export type Section =
  | { w: number; h: number; x: number[]; y: number[] }
  | { inner: number; outer: number };
export type Sized = Pick<Segment, "shape" | "widthIn" | "heightIn" | "diameterIn">;
export function sectionOf(s: Sized, u: number[], roll: number[] | null = null): Section | null {
  const [w, h] = [(s.widthIn ?? 0) / 24, (s.heightIn ?? 0) / 24];
  if (s.shape === "round" || (!w && !h)) {
    const r = (s.diameterIn ?? 0) / 24;
    return r > 0 ? { inner: r, outer: r } : null;
  }
  if (!w || !h) return null;
  const rolled = roll?.length === 3 ? unit(add(roll, u, -dot(roll, u))) : null;
  const x =
    s.shape !== "rectangular"
      ? null
      : (rolled ?? (Math.abs(u[2]!) < 0.99 ? unit([-u[1]!, u[0]!, 0]) : null));
  if (!x) return { inner: Math.min(w, h), outer: Math.hypot(w, h) };
  const y = [
    u[1]! * x[2]! - u[2]! * x[1]!,
    u[2]! * x[0]! - u[0]! * x[2]!,
    u[0]! * x[1]! - u[1]! * x[0]!,
  ];
  return { w, h, x, y };
}

export function axisOf(e: Element, c: Element["connectors"][number]): number[] | null {
  if (c.kind === "curve" && "polyline" in e) return null;
  const facing = c.facing?.length === 3 ? unit(c.facing) : null;
  if (facing) return facing;
  if ("polyline" in e) {
    const poly = e.polyline;
    if (poly.length < 2) return null;
    const first = dist(c.point, poly[0]!) <= dist(c.point, poly.at(-1)!);
    return first ? unit(sub(poly[0]!, poly[1]!)) : unit(sub(poly.at(-1)!, poly.at(-2)!));
  }
  const out = e.point ? sub(c.point, e.point) : [];
  if (Math.hypot(...out) > 0.01) return unit(out);
  const others = e.connectors.filter((o) => o !== c && o.point.length === 3);
  if (!others.length) return null;
  const mid = c.point.map((_, k) => others.reduce((s, o) => s + o.point[k]!, 0) / others.length);
  return unit(sub(c.point, mid));
}

interface Port {
  k: string;
  stored: string;
  id: number;
  index: number;
  point: number[];
  axis: number[] | null;
  captured: boolean;
  cls: string | null;
}
type Onto = { segment: Segment; at: number; point: number[] } | { port: Port };
type Face =
  | {
      label: "side";
      owner: number;
      cls: string | null;
      segment: Segment;
      a: number[];
      u: number[];
      len: number;
      run: number;
      section: Section;
    }
  | {
      label: "capped end" | "connector face";
      owner: number;
      cls: string | null;
      origin: number[];
      normal: number[];
      section: Section;
      onto: Onto;
    };
type Side = Extract<Face, { label: "side" }>;

export const rollOf = (s: Segment) =>
  s.connectors.find((c) => c.widthAxis?.length === 3)?.widthAxis ?? null;

export function sidesOf(segments: readonly Segment[]): Side[] {
  const sides: Side[] = [];
  for (const s of segments) {
    let run = 0;
    for (let i = 1; i < s.polyline.length; i++) {
      const a = s.polyline[i - 1]!,
        len = dist(a, s.polyline[i]!),
        u = unit(sub(s.polyline[i]!, a)),
        section = u && sectionOf(s, u, rollOf(s));
      if (u && section)
        sides.push({
          label: "side",
          owner: s.id,
          cls: segmentClass(s),
          segment: s,
          a,
          u,
          len,
          run,
          section,
        });
      run += len;
    }
  }
  return sides;
}

export interface CapFace {
  owner: number;
  segment: Segment;
  end: number[];
  at: number;
  origin: number[];
  normal: number[];
  section: Section;
}

export function capFacesOf(snapshot: DuctSnapshot): CapFace[] {
  const byId = new Map(snapshot.segments.map((s) => [s.id, s]));
  const out: CapFace[] = [];
  for (const cap of snapshot.nodes)
    for (const c of cap.kind === "cap" ? cap.connectors : []) {
      const capPeer = peerTarget(c);
      const s = capPeer ? byId.get(capPeer.elementId) : undefined;
      const end = s?.connectors.find((p) => p.index === capPeer!.connector);
      const poly = s?.polyline ?? [];
      if (!s || !end || poly.length < 2) continue;
      const first = dist(end.point, poly[0]!) <= dist(end.point, poly.at(-1)!);
      const [e, f] = first ? [poly[0]!, poly[1]!] : [poly.at(-1)!, poly.at(-2)!];
      const normal = unit(sub(e, f));
      const section = normal && sectionOf(s, normal, rollOf(s));
      if (!normal || !section) continue;
      const at = first ? 0 : s.polyline.slice(1).reduce((t, q, i) => t + dist(poly[i]!, q), 0);
      out.push({
        owner: s.id,
        segment: s,
        end: e,
        at,
        origin: add(e, normal, CAP_THICKNESS_IN / 12),
        normal,
        section,
      });
    }
  return out;
}

function facesOf(snapshot: DuctSnapshot, open: readonly Port[]): Face[] {
  const faces: Face[] = sidesOf(snapshot.segments);
  for (const f of capFacesOf(snapshot))
    faces.push({
      label: "capped end",
      owner: f.owner,
      cls: segmentClass(f.segment),
      origin: f.origin,
      normal: f.normal,
      section: f.section,
      onto: { segment: f.segment, at: f.at, point: f.end },
    });
  const elements = new Map<number, Element>(
    [...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]),
  );
  for (const port of open) {
    const c = elements.get(port.id)!.connectors.find((x) => x.index === port.index)!;
    const section = port.axis && sectionOf(c, port.axis, c.widthAxis ?? null);
    if (port.axis && section)
      faces.push({
        label: "connector face",
        owner: port.id,
        cls: port.cls,
        origin: port.point,
        normal: port.axis,
        section,
        onto: { port },
      });
  }
  return faces;
}

export function depth(face: Side, p: number[]) {
  const { section } = face;
  const t = dot(sub(p, face.a), face.u);
  if (t < 0 || t > face.len) return null;
  const r = add(sub(p, face.a), face.u, -t);
  let d: number, normal: number[] | null;
  if ("inner" in section) {
    const n = Math.hypot(...r);
    d = n > section.outer ? n - section.outer : n < section.inner ? n - section.inner : 0;
    normal = d < 0 ? null : r.map((v) => -v / n);
  } else {
    const [x, y] = [dot(r, section.x), dot(r, section.y)];
    const [dx, dy] = [Math.abs(x) - section.w, Math.abs(y) - section.h];
    if (Math.min(dx, dy) > 0) return null;
    [d, normal] =
      dx >= dy
        ? [dx, section.x.map((v) => -Math.sign(x) * v)]
        : [dy, section.y.map((v) => -Math.sign(y) * v)];
    if (d < 0) normal = null;
  }
  return { t, d, normal };
}

function land(face: Face, p: number[], axis: number[]): { d: number; onto: Onto } | null {
  const { section } = face;
  if (face.label === "side") {
    const at = depth(face, p);
    if (!at) return null;
    const { t, d, normal } = at;
    const along = dot(axis, face.u);
    const outward =
      Math.abs(along) >= ACROSS_COS && Math.sign(along) !== (t < face.len / 2 ? 1 : -1);
    if (normal ? dot(axis, normal) <= AXIS_COS : outward) return null;

    return { d, onto: { segment: face.segment, at: face.run + t, point: add(face.a, face.u, t) } };
  }
  if (dot(axis, face.normal) >= -AXIS_COS) return null;
  const v = sub(p, face.origin);
  const d = dot(v, face.normal);
  const r = add(v, face.normal, -d);
  const within =
    "inner" in section
      ? Math.hypot(...r) <= section.outer
      : Math.abs(dot(r, section.x)) <= section.w && Math.abs(dot(r, section.y)) <= section.h;
  return within ? { d, onto: face.onto } : null;
}

export const verdictOf = (work: DuctsDesign | null, id: string) => {
  const value = work?.assumptions[id]?.edit?.value;
  return value?.kind === "verdict" ? value.verdict : null;
};
const differ = (a: string | null, b: string | null) => a != null && b != null && a !== b;

function components(elements: Element[], equipment: ReadonlySet<number>) {
  const up = new Map<number, number>();
  const find = (x: number): number => {
    const p = up.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    up.set(x, root);
    return root;
  };
  const union = (a: number, b: number) => {
    if (equipment.has(a) || equipment.has(b)) return;
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) up.set(ra, rb);
  };
  const byId = new Map(elements.map((e) => [e.id, e]));
  for (const e of elements)
    for (const c of e.connectors) {
      const to = peerTarget(c);
      const back = to && byId.get(to.elementId)?.connectors.find((p) => p.index === to.connector);
      const backPeer = back ? peerTarget(back) : null;
      if (to && backPeer?.elementId === e.id && backPeer.connector === c.index)
        union(e.id, to.elementId);
    }
  return { find, union };
}

export const topologyRulingsKey = (work: DuctsDesign | null) =>
  JSON.stringify(
    Object.entries(work?.assumptions ?? {})
      .flatMap(([key, cell]) => {
        const value = cell.edit?.value;
        return value?.kind === "verdict" ? [[key, value.verdict]] : [];
      })
      .sort(([a], [b]) => a!.localeCompare(b!)),
  );

const inferences = new WeakMap<Capture<DuctSnapshot>, { key: string; value: Inference }>();

export function inferJoints(
  snapshot: Capture<DuctSnapshot>,
  tolIn = 1,
  work: DuctsDesign | null = null,
): Inference {
  const key = `${tolIn}:${topologyRulingsKey(work)}`;
  const hit = inferences.get(snapshot);
  if (hit?.key === key) return hit.value;
  const value = infer(snapshot, tolIn, work);
  inferences.set(snapshot, { key, value });
  return value;
}

function infer(
  snapshot: Capture<DuctSnapshot>,
  tolIn = 1,
  work: DuctsDesign | null = null,
): Inference {
  const tol = tolIn / 12;
  const elements: Element[] = [...snapshot.nodes, ...snapshot.segments].sort(byUniqueId);
  const equipment = new Set(snapshot.nodes.filter((n) => n.kind === "equipment").map((n) => n.id));
  const open: Port[] = elements.flatMap((e) =>
    e.connectors
      .filter((c) => isVacant(c) && c.point.length === 3)
      .map((c) => ({
        k: key(e.id, c.index),
        stored: endOf(e, c.index),
        id: e.id,
        index: c.index,
        point: c.point,
        axis: axisOf(e, c),
        captured: c.facing?.length === 3 && unit(c.facing) != null,
        cls: classOf(c.classification),
      })),
  );
  const { find, union } = components(elements, equipment);
  const byId = new Map(elements.map((e) => [e.id, e]));
  const label = elementLabeler(snapshot);
  const named = (id: number) => {
    const system = byId.get(id)?.systemName;
    return system ? `${label(id)} (${system})` : label(id);
  };
  const gradeJoint = (p: Port, q: Port, crossing: boolean): DuctInferenceGrade => {
    if (
      crossing ||
      (p.captured && q.captured && p.axis && q.axis && dot(p.axis, q.axis) >= AXIS_COS)
    )
      return "anomalous";
    if (!p.axis || !q.axis || p.cls !== q.cls) return "stretched";
    const r = sub(q.point, p.point);
    const lateral = Math.hypot(...add(r, p.axis, -dot(r, p.axis))) * 12;
    return dist(p.point, q.point) * 12 <= NEAR_MISS_GAP_IN &&
      dot(p.axis, q.axis) < -NEAR_MISS_OPPOSED_COS &&
      lateral <= NEAR_MISS_CENTRED_IN
      ? "near-miss"
      : "stretched";
  };
  const anomaly = (crossing: boolean, a: number, b: number) =>
    crossing
      ? `${named(a)} and ${named(b)} are joined across air classifications by a person's connect verdict. Fix: put both on one system in Revit.`
      : `${named(a)} and ${named(b)} are joined though their connectors face the same way, so one is reversed. Fix: flip the reversed connector (Family Foundry migration) or replace the family.`;
  const joints: InferredJoint[] = [],
    taps: InferredTap[] = [],
    inline: InferredInline[] = [],
    findings: ProximityFinding[] = [];
  const used = new Set<string>();
  const warned = new Set<string>();
  const across = (id: string, elementIds: number[], note: string) => {
    if (warned.has(id)) return;
    warned.add(id);
    findings.push({ id, kind: "near-miss-across-classifications", elementIds, note, grade: null });
  };
  const closes = (id: string, a: number, b: number) => {
    if (!equipment.has(a) && !equipment.has(b) && find(a) === find(b))
      findings.push({
        id: `loop-by-inference:${id.slice("proximity:".length)}`,
        kind: "loop-by-inference",
        elementIds: [a, b],
        note: "this inferred join closes a loop: its two ends were already connected another way",
        grade: null,
      });
    union(a, b);
  };
  const portOf = new Map(open.map((p) => [p.k, p]));
  for (const issue of snapshot.issues) {
    const host = issue.kind === "inline" ? issue.inline : null;
    const n = host ? byId.get(issue.elementId) : undefined;
    if (!host || !n || "polyline" in n || !byId.has(host.segmentId)) continue;
    const [p, q] = host.ports.map((index) => portOf.get(key(n.id, index)));
    if (!p || !q) continue;
    const id = pairKey("proximity", endOf(n), endOf(byId.get(host.segmentId)!));
    if (verdictOf(work, id) === "ignore") continue;
    used.add(p.k).add(q.k);
    const at = host.atFt;
    const ports: [string, string] = [p.k, q.k];
    inline.push({
      id,
      node: n.id,
      segment: host.segmentId,
      kind: "inline-by-inference",
      ports,
      grade: "stretched",
    });
    findings.push({
      id,
      kind: "inline-by-inference",
      elementIds: [n.id, host.segmentId],
      note: `${subjectName(n.kind)}${n.family ? ` (${n.family})` : ""} lies inside ${named(host.segmentId)}, ${at.toFixed(2)} ft along it and aligned with it, with neither end connected; counted inline on it`,
      grade: "stretched",
    });
    closes(id, n.id, host.segmentId);
  }
  const pairs: { a: (typeof open)[number]; b: (typeof open)[number]; d: number }[] = [];
  const near = cells(
    open.map((p) => [p.point.map((v) => v - tol), p.point.map((v) => v + tol)] as const),
    tol || 1,
  );
  for (let i = 0; i < open.length; i++)
    for (const j of near(open[i]!.point)) {
      if (j <= i) continue;
      const [a, b] = [open[i]!, open[j]!].sort((x, y) => (x.stored < y.stored ? -1 : 1));
      const d = dist(a!.point, b!.point);
      if (a!.id !== b!.id && d <= tol) pairs.push({ a: a!, b: b!, d });
    }
  pairs.sort(
    (x, y) =>
      x.d - y.d || x.a.stored.localeCompare(y.a.stored) || x.b.stored.localeCompare(y.b.stored),
  );
  for (const { a, b, d } of pairs) {
    if (used.has(a.k) || used.has(b.k)) continue;
    const id = pairKey("proximity", a.stored, b.stored);
    const verdict = verdictOf(work, id);
    if (verdict === "ignore") continue;
    const gapIn = d * 12;
    const what = `open ends ${a.k} and ${b.k} are ${gapIn.toFixed(2)} in apart`;
    const crossing = differ(a.cls, b.cls);
    if (crossing && verdict !== "connect") {
      across(
        id,
        [a.id, b.id],
        `${what}, but ${a.k} is ${a.cls} and ${b.k} is ${b.cls}; not joined`,
      );
      continue;
    }
    used.add(a.k).add(b.k);
    const grade = gradeJoint(a, b, crossing);
    joints.push({ id, a: a.k, b: b.k, kind: "joined-by-proximity", gapIn, grade });
    findings.push({
      id,
      kind: "joined-by-proximity",
      elementIds: [a.id, b.id],
      note: grade === "anomalous" ? anomaly(crossing, a.id, b.id) : `${what}; joined`,
      grade,
    });
    closes(id, a.id, b.id);
  }
  const faces = facesOf(
    snapshot,
    open.filter((p) => !inline.some((x) => x.ports.includes(p.k))),
  );
  const faceTol = FACE_TOL_IN / 12;
  const faceAt = cells(
    faces.map((f) => {
      const ends = f.label === "side" ? [f.a, add(f.a, f.u, f.len)] : [f.origin];
      const r = ("inner" in f.section ? f.section.outer : f.section.w + f.section.h) + 2 * faceTol;
      const box = (k: number) => ends.map((e) => e[k]!);
      return [
        [0, 1, 2].map((k) => Math.min(...box(k)) - r),
        [0, 1, 2].map((k) => Math.max(...box(k)) + r),
      ] as const;
    }),
    1,
  );
  for (const p of open) {
    if (used.has(p.k) || !p.axis) continue;
    const hits = faceAt(p.point)
      .map((i) => faces[i]!)
      .flatMap((face) => {
        const hit = face.owner === p.id ? null : land(face, p.point, p.axis!);
        const near = hit && (face.label === "side" ? hit.d <= faceTol : Math.abs(hit.d) <= faceTol);
        return near ? [{ ...hit, face }] : [];
      })
      .sort(
        (x, y) =>
          Math.abs(x.d) - Math.abs(y.d) ||
          byUniqueId(byId.get(x.face.owner)!, byId.get(y.face.owner)!),
      );
    for (const { d, onto, face } of hits) {
      const gapIn = d * 12;
      const how = `${Math.abs(gapIn).toFixed(2)} in ${gapIn < 0 ? "into" : "short of"} its face`;
      const q = "port" in onto ? onto.port : null;
      const id = pairKey("proximity", p.stored, q?.stored ?? endOf(byId.get(face.owner)!));
      const verdict = verdictOf(work, id);
      const crossing = differ(p.cls, face.cls);
      if (verdict === "ignore") {
        if (crossing) continue;
        break;
      }
      const lands =
        "port" in onto
          ? `an open end of ${named(p.id)} lands on an open connector of ${named(onto.port.id)}, ${how}, ${dist(p.point, onto.port.point) * 12 > 0.005 ? `${(dist(p.point, onto.port.point) * 12).toFixed(2)} in from its centre` : "centred"}`
          : `an open end of ${named(p.id)} lands on the ${face.label} of ${named(face.owner)}, ${how}, ${onto.at.toFixed(2)} ft along it`;
      if (crossing && verdict !== "connect") {
        across(
          id,
          [p.id, face.owner],
          `${lands}, but one is ${p.cls} and the other ${face.cls}; not joined`,
        );
        continue;
      }
      used.add(p.k);
      if ("port" in onto) {
        used.add(onto.port.k);
        const grade = gradeJoint(p, onto.port, crossing);
        joints.push({ id, a: p.k, b: onto.port.k, kind: "joined-by-proximity", gapIn, grade });
        findings.push({
          id,
          kind: "joined-by-proximity",
          elementIds: [p.id, onto.port.id],
          note: grade === "anomalous" ? anomaly(crossing, p.id, onto.port.id) : `${lands}; joined`,
          grade,
        });
        closes(id, p.id, onto.port.id);
        break;
      }
      const { segment, at, point } = onto;
      const through = !("polyline" in byId.get(p.id)!) && -gapIn > THROUGH_IN;
      const grade: DuctInferenceGrade = crossing || through ? "anomalous" : "stretched";
      taps.push({
        id,
        a: p.k,
        segment: segment.id,
        kind: "tap-by-proximity",
        gapIn,
        at,
        point,
        grade,
      });
      findings.push({
        id,
        kind: "tap-by-proximity",
        elementIds: [p.id, segment.id],
        note: crossing
          ? anomaly(true, p.id, segment.id)
          : through
            ? `${named(p.id)}'s connector sits ${(-gapIn).toFixed(2)} in inside ${named(segment.id)}, ${at.toFixed(2)} ft along it, not at its end; tapped there. Fix: move the part to the duct's end or face, or replace the family.`
            : `${lands}; tapped`,
        grade,
      });
      closes(id, p.id, segment.id);
      break;
    }
  }
  const ends = open.filter((q) => q.axis && "polyline" in byId.get(q.id)!);
  for (const p of open) {
    const e = byId.get(p.id)!;
    if (used.has(p.k) || !p.axis || "polyline" in e || e.kind !== "terminal") continue;
    const best = ends
      .flatMap((q) => {
        if (used.has(q.k) || Math.abs(dot(p.axis!, q.axis!)) < ALONG_COS) return [];
        const s = byId.get(q.id) as Segment;
        const c = s.connectors.find((x) => x.index === q.index)!;
        const section = sectionOf(c, q.axis!, c.widthAxis ?? null);
        const v = sub(p.point, q.point);
        const plane = dot(v, q.axis!);
        const r = add(v, q.axis!, -plane);
        const within =
          section &&
          ("inner" in section
            ? Math.hypot(...r) <= section.outer
            : Math.abs(dot(r, section.x)) <= section.w && Math.abs(dot(r, section.y)) <= section.h);
        const inside = sidesOf([s]).some((side) => (depth(side, p.point)?.d ?? 1) <= 0);
        return within && (Math.abs(plane) <= faceTol || inside) ? [{ q, s, plane }] : [];
      })
      .sort((x, y) => dist(p.point, x.q.point) - dist(p.point, y.q.point))[0];
    if (!best) continue;
    const { q, s, plane } = best;
    const id = pairKey("proximity", p.stored, q.stored);
    const verdict = verdictOf(work, id);
    if (verdict === "ignore") continue;
    const crossing = differ(p.cls, q.cls);
    const where =
      plane < -faceTol
        ? `sits inside ${named(s.id)}, ${(-plane * 12).toFixed(2)} in from its open end, not at its end`
        : `sits at the open end of ${named(s.id)}, ${Math.abs(plane * 12).toFixed(2)} in ${plane < 0 ? "inside" : "beyond"} it`;
    if (crossing && verdict !== "connect") {
      across(
        id,
        [p.id, s.id],
        `${named(p.id)} ${where}, but one is ${p.cls} and the other ${q.cls}; not joined`,
      );
      continue;
    }
    used.add(p.k).add(q.k);
    const gapIn = plane * 12;
    joints.push({ id, a: p.k, b: q.k, kind: "joined-by-proximity", gapIn, grade: "anomalous" });
    findings.push({
      id,
      kind: "joined-by-proximity",
      elementIds: [p.id, s.id],
      note: `${named(p.id)}'s connector faces ${dot(p.axis, q.axis!) > 0 ? "away from" : "into"} its duct and it ${where}; treated as ${s.systemName ?? named(s.id)}'s terminal. Fix: replace the stand-in family or flip its connector (Family Foundry migration).`,
      grade: "anomalous",
    });
    closes(id, p.id, s.id);
  }
  const mouths = faces.filter(
    (f): f is Extract<Face, { origin: number[] }> =>
      f.label === "connector face" && "port" in f.onto && !used.has(f.onto.port.k),
  );
  for (let i = 0; i < mouths.length; i++)
    for (let j = i + 1; j < mouths.length; j++) {
      const a = mouths[i]!,
        b = mouths[j]!;
      if (!("port" in a.onto) || !("port" in b.onto) || a.owner === b.owner) continue;
      const gapIn = dist(a.origin, b.origin) * 12;
      if (gapIn <= Math.max(FACE_TOL_IN, tolIn) || gapIn > MISSED_JOIN_MAX_IN) continue;
      if (dot(a.normal, b.normal) > -NEAR_MISS_OPPOSED_COS) continue;
      const ab = land(a, b.origin, b.normal),
        ba = land(b, a.origin, a.normal);
      if (!ab || !ba) continue;
      const ports = [a.onto.port, b.onto.port].sort((p, q) => p.id - q.id || p.index - q.index);
      const connectors: [string, string] = [ports[0]!.k, ports[1]!.k];
      findings.push({
        id: pairKey("missed-join", ports[0]!.stored, ports[1]!.stored),
        kind: "missed-join",
        elementIds: ports.map((p) => p.id),
        connectors,
        gapIn,
        note: `Open ends of ${named(ports[0]!.id)} and ${named(ports[1]!.id)} are ${gapIn.toFixed(2)} in apart with opposed faces; possible missed join, not joined or priced across the gap.`,
        grade: null,
      });
    }
  return { joints, taps, inline, findings };
}

export interface InferredLink {
  id: string;
  between: readonly [number, number];
  grade: DuctInferenceGrade;
  ruled: boolean;
}

export function tolerate(
  snapshot: Capture<DuctSnapshot>,
  work: DuctsDesign | null = null,
  tolIn = 1,
): Inference & { snapshot: DuctSnapshot; links: InferredLink[] } {
  const inference = inferJoints(snapshot, tolIn, work);
  const link = (
    x: { id: string; grade: DuctInferenceGrade },
    between: readonly [number, number],
  ) => ({
    id: x.id,
    between,
    grade: x.grade,
    ruled: verdictOf(work, x.id) === "connect",
  });
  const links: InferredLink[] = [
    ...inference.joints.map((j) => link(j, [parse(j.a).elementId, parse(j.b).elementId])),
    ...inference.taps.map((t, i) => link(t, [-(i + 1), parse(t.a).elementId])),
    ...inference.inline.flatMap((x, i) => [
      link(x, [x.segment, x.node]),
      link(x, [x.node, -(inference.taps.length + i + 1)]),
    ]),
  ];
  if (!inference.joints.length && !inference.taps.length && !inference.inline.length)
    return { snapshot, links, ...inference };
  const nodes = snapshot.nodes.map((n) => ({
    ...n,
    connectors: n.connectors.map((c) => ({ ...c })),
  }));
  const segments = snapshot.segments.map((s) => ({
    ...s,
    connectors: s.connectors.map((c) => ({ ...c })),
  }));
  const byId = new Map<number, Element>([...nodes, ...segments].map((e) => [e.id, e]));
  const port = (k: string) => {
    const { elementId, connector } = parse(k);
    return byId.get(elementId)!.connectors.find((c) => c.index === connector)!;
  };
  const consumed = new Set<string>();
  const groups = new Map(snapshot.groups.map((g) => [g.id, { ...g, rootIds: [...g.rootIds] }]));
  const alias = new Map<string, string>();
  const canon = (id: string): string => {
    const to = alias.get(id);
    return to == null ? id : canon(to);
  };
  const bridge = (a: number, b: number) => {
    const ga = byId.get(a)!.groupId ?? null,
      gb = byId.get(b)!.groupId ?? null;
    if (ga == null && gb == null) return;
    if (ga == null || gb == null) {
      const group = groups.get(canon(ga ?? gb!))!;
      const root = ga == null ? a : b;
      if (!group.rootIds.includes(root)) group.rootIds.push(root);
      return;
    }
    const [x, y] = [canon(ga), canon(gb)];
    if (x === y) return;
    const gx = groups.get(x)!,
      gy = groups.get(y)!;
    const keep =
      gx.rootIds.length >= gy.rootIds.length && (gx.rootIds.length > gy.rootIds.length || x < y)
        ? x
        : y;
    const drop = keep === x ? y : x;
    const [k, d] = [groups.get(keep)!, groups.get(drop)!];
    k.rootIds.push(...d.rootIds.filter((r) => !k.rootIds.includes(r)));
    k.classifications = [...new Set([...k.classifications, ...d.classifications])];
    k.systemNames = [...new Set([...k.systemNames, ...d.systemNames])];
    k.terminalCount += d.terminalCount;
    k.elementCount += d.elementCount;
    k.loops += d.loops;
    k.issueIds = [...k.issueIds, ...d.issueIds];
    groups.delete(drop);
    alias.set(drop, keep);
  };
  for (const j of inference.joints) {
    let b = j.b;
    if (consumed.has(b)) {
      const owner = byId.get(parse(b).elementId)!;
      const index = Math.max(-1, ...owner.connectors.map((c) => c.index)) + 1;
      owner.connectors.push({ ...port(b), index, peer: { kind: "vacant" } });
      b = key(owner.id, index);
    }
    port(j.a).peer = { kind: "element", target: parse(b) };
    port(b).peer = { kind: "element", target: parse(j.a) };
    consumed.add(j.a).add(b);
    bridge(parse(j.a).elementId, parse(b).elementId);
  }
  inference.taps.forEach((t, i) => {
    const id = -(i + 1);
    const main = byId.get(t.segment) as Segment;
    const branch = parse(t.a);
    const p = port(t.a);
    const point = t.point;
    const index = Math.max(-1, ...main.connectors.map((c) => c.index)) + 1;
    main.connectors.push({
      ...p,
      index,
      kind: "curve",
      point,
      peer: { kind: "element", target: { elementId: id, connector: 0 } },
    });
    p.peer = { kind: "element", target: { elementId: id, connector: 1 } };
    const tap: Node = {
      id,
      kind: "fitting",
      category: "Fitting",
      family: "Inferred tap",
      type: null,
      partType: "Tap",
      levelId: main.levelId ?? null,
      point,
      groupId: main.groupId ?? null,
      systemName: main.systemName ?? null,
      classification: main.classification ?? null,
      connectors: [
        {
          ...p,
          index: 0,
          kind: "end",
          point,
          peer: { kind: "element", target: { elementId: main.id, connector: index } },
        },
        {
          ...p,
          index: 1,
          kind: "end",
          peer: {
            kind: "element",
            target: { elementId: branch.elementId, connector: branch.connector },
          },
        },
      ],
      facts: [],
      uniqueId: `inference:${t.id}`,
    };
    nodes.push(tap);
    byId.set(id, tap);
    consumed.add(t.a);
    if (main.groupId != null) groups.get(canon(main.groupId))!.elementCount += 1;
    bridge(branch.elementId, main.id);
  });
  const flows = [...snapshot.flows];
  inference.inline.forEach((x, i) => {
    const id = -(inference.taps.length + i + 1);
    const main = byId.get(x.segment) as Segment;
    const [a, b] = [main.polyline[0]!, main.polyline.at(-1)!];
    const len = dist(a, b);
    const u = unit(sub(b, a))!;
    const along = (p: number[]) => Math.max(0, Math.min(len, dot(sub(p, a), u)));
    const [first, second] = x.ports.map(port);
    const [cut, resume] = [along(first!.point), along(second!.point)];
    const far = main.connectors.filter((c) =>
      c.kind === "end" ? dist(c.point, b) < dist(c.point, a) : along(c.point) > cut,
    );
    const moved = new Set(far.map((c) => c.index));
    const template = far.find((c) => c.kind === "end") ?? main.connectors[0]!;
    const index = Math.max(-1, ...main.connectors.map((c) => c.index)) + 1;
    const end = (point: number[], k: string) => ({
      ...template,
      index,
      kind: "end",
      point,
      peer: { kind: "element" as const, target: parse(k) },
    });
    const rest: Segment = {
      ...main,
      id,
      uniqueId: `inference:${x.id}:far`,
      polyline: [add(a, u, resume), b],
      lengthFt: (main.lengthFt * (len - resume)) / len,
      connectors: [...far, end(add(a, u, resume), x.ports[1])],
    };
    for (const e of byId.values())
      for (const c of e.connectors) {
        const peer = peerTarget(c);
        if (peer?.elementId === main.id && moved.has(peer.connector))
          c.peer = { kind: "element", target: { elementId: id, connector: peer.connector } };
      }
    main.polyline = [a, add(a, u, cut)];
    main.lengthFt = (main.lengthFt * cut) / len;
    main.connectors = [
      ...main.connectors.filter((c) => !moved.has(c.index)),
      end(add(a, u, cut), x.ports[0]),
    ];
    first!.peer = { kind: "element", target: { elementId: main.id, connector: index } };
    second!.peer = { kind: "element", target: { elementId: id, connector: index } };
    segments.push(rest);
    byId.set(id, rest);
    const flow = flows.find((f) => f.segmentId === main.id);
    if (flow) flows.push({ ...flow, segmentId: id });
    consumed.add(x.ports[0]).add(x.ports[1]);
    if (main.groupId != null) groups.get(canon(main.groupId))!.elementCount += 1;
    bridge(x.node, main.id);
  });
  const regroup = <T extends { groupId?: string | null }>(e: T): T =>
    e.groupId == null ? e : { ...e, groupId: canon(e.groupId) };
  const answered = (issue: DuctSnapshot["issues"][number]) =>
    issue.kind === "open-end" &&
    issue.connector != null &&
    consumed.has(key(issue.elementId, issue.connector));
  const issues = snapshot.issues.filter((i) => !answered(i));
  const kept = new Set(issues.map((i) => i.id));
  const merged: Group[] = snapshot.groups.flatMap((g) => {
    const group = groups.get(g.id);
    return group ? [{ ...group, issueIds: group.issueIds.filter((id) => kept.has(id)) }] : [];
  });
  return {
    ...inference,
    links,
    snapshot: {
      ...snapshot,
      groups: merged,
      nodes: nodes.map(regroup),
      segments: segments.map(regroup),
      flows,
      issues,
    },
  };
}
