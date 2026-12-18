/**
 * What Revit's own healer would do with one join, predicted from the capture. A port of the
 * refusal gates in `DuctHealer.Join` (dotnet/Pe.Revit.Global/Lib/Mep/DuctHealer.cs), in its order:
 * the first refusing gate is the predicted native outcome; every gate is still reported so a person
 * sees all the reasons, not just the first. A gate the capture cannot decide says `unknown`.
 *
 * This is the third question of the FC-4 counterexample ("which repairs can Revit actually
 * perform?"), kept apart from the second ("how should a proposed design treat the gap?"): a design
 * criterion of 4 in never widens `DuctHealer.JoinGapIn`, which is a compile-time constant.
 */
import { axisOf, type Conn, type El } from "./measure.ts";

/** `DuctHealer.CoincidentIn`, `JoinGapIn` (= `DuctHealth.AutoJoinGapIn`), `CheckTolIn`, `SizeTolIn`, `OpposedCos`. */
export const NATIVE = {
  coincidentIn: 1 / 16,
  joinGapIn: 3.0,
  checkTolIn: 1 / 16,
  sizeTolIn: 0.01,
  opposedCos: 0.999,
} as const;

export type GateState = "pass" | "refuse" | "unknown";
export interface Gate {
  gate: string;
  state: GateState;
  /** The words DuctHealer throws when this gate refuses. */
  says: string;
}
export interface HealPrediction {
  request: { kind: "join"; end: string; other: string };
  gates: Gate[];
  predicted:
    | { outcome: "refused"; reason: string; gate: string; reasonCertain: boolean }
    | { outcome: "planned"; how: "connect" | "union" | "extend" }
    | { outcome: "unknown"; why: string };
}

const sub = (a: readonly number[], b: readonly number[]) => a.map((x, i) => x - b[i]!);
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
const norm = (a: readonly number[]) => Math.sqrt(dot(a, a));
const isEquipment = (e: El) => e.kind === "equipment" || e.category === "Mechanical Equipment";
const isDuct = (e: El) => Array.isArray(e.polyline) && e.kind === "duct";
const dims = (c: Conn) =>
  c.shape === "round"
    ? { shape: "round", w: c.diameterIn ?? 0, h: c.diameterIn ?? 0 }
    : { shape: c.shape ?? "unknown", w: c.widthIn ?? 0, h: c.heightIn ?? 0 };
const size = (d: ReturnType<typeof dims>) =>
  d.shape === "round" ? `${d.w.toFixed(3)}ø` : `${d.w.toFixed(3)}x${d.h.toFixed(3)}`;

export function predictJoin(
  els: ReadonlyMap<number, El>,
  end: { elementId: number; connector: number },
  other: { elementId: number; connector: number },
): HealPrediction {
  const keyA = `${end.elementId}:${end.connector}`;
  const keyB = `${other.elementId}:${other.connector}`;
  const ea = els.get(end.elementId);
  const eb = els.get(other.elementId);
  const a = ea?.connectors.find((c) => c.index === end.connector);
  const b = eb?.connectors.find((c) => c.index === other.connector);
  const gates: Gate[] = [];
  const gate = (name: string, state: GateState, says: string) => gates.push({ gate: name, state, says });
  if (!ea || !eb || !a || !b) {
    return {
      request: { kind: "join", end: keyA, other: keyB },
      gates,
      predicted: { outcome: "unknown", why: "an end is not in the capture" },
    };
  }
  gate("open:end", a.connectedTo ? "refuse" : "pass", `${keyA} is already connected`);
  gate("open:other", b.connectedTo ? "refuse" : "pass", `${keyB} is already connected`);
  gate("distinct-owners", ea.id === eb.id ? "refuse" : "pass", "both ends are on one element");
  const equip = [ea, eb].find(isEquipment);
  gate(
    "not-equipment",
    equip ? "refuse" : "pass",
    `${equip?.id ?? "?"} is equipment; a join there splits or merges systems and is a person's`,
  );
  const [da, db] = [dims(a), dims(b)];
  gate("same-shape", da.shape === db.shape ? "pass" : "refuse", "the ends differ in shape; a transition is a person's");
  const sizeOk =
    da.shape === db.shape && Math.abs(da.w - db.w) <= NATIVE.sizeTolIn && Math.abs(da.h - db.h) <= NATIVE.sizeTolIn;
  gate("same-size", sizeOk ? "pass" : "refuse", `the ends differ in size (${size(da)} and ${size(db)}); a transition is a person's`);
  const cls = [a.classification, b.classification];
  gate(
    "same-classification",
    cls.some((x) => !x) ? "unknown" : cls[0] === cls[1] ? "pass" : "refuse",
    `the ends are ${cls[0]} and ${cls[1]}; a person joins across classifications`,
  );
  // A connector's own system is not in the capture (equipment states a joined list of system names).
  gate("same-system", "unknown", "the ends are on different systems; joining them merges systems and is a person's");
  const gapIn = norm(sub(b.point, a.point)) * 12;
  const coincident = gapIn <= NATIVE.coincidentIn;
  gate(
    "within-heal-limit",
    coincident || gapIn <= NATIVE.joinGapIn ? "pass" : "refuse",
    `the ends are ${gapIn.toFixed(2)} in apart, past the ${NATIVE.joinGapIn} in heal limit; a person's`,
  );
  const za = axisOf(ea, a);
  const zb = axisOf(eb, b);
  const r = sub(b.point, a.point);
  const facing = za && zb ? dot(za, zb) : null;
  const axial = za ? dot(r, za) : null;
  gate(
    "face-each-other",
    coincident ? "pass" : facing == null || axial == null ? "unknown" : facing > -NATIVE.opposedCos || axial <= 0 ? "refuse" : "pass",
    "the ends do not face each other",
  );
  const lateralIn = za && axial != null ? norm(r.map((x, i) => x - za[i]! * axial)) * 12 : null;
  gate(
    "on-one-axis",
    coincident ? "pass" : lateralIn == null ? "unknown" : lateralIn > NATIVE.checkTolIn ? "refuse" : "pass",
    `the ends are ${lateralIn?.toFixed(2) ?? "?"} in off one axis; a person's`,
  );
  const wa = a.widthAxis, wb = b.widthAxis;
  gate(
    "not-rolled",
    coincident || da.shape !== "rectangular"
      ? "pass"
      : !wa || !wb
        ? "unknown"
        : Math.abs(dot(wa, wb)) / (norm(wa) * norm(wb)) < NATIVE.opposedCos
          ? "refuse"
          : "pass",
    "the rectangular ends are rolled against each other",
  );
  const ducts = [ea, eb].filter(isDuct).length;
  gate(
    "has-duct-to-move",
    coincident || ducts > 0 ? "pass" : "refuse",
    `a ${gapIn.toFixed(2)} in gap between two parts has no duct to extend; a person's`,
  );
  const first = gates.find((g) => g.state === "refuse");
  const unknown = gates.find((g) => g.state === "unknown");
  // Any refusal means Revit refuses; the reason is certain only when no undecidable gate runs before it.
  const predicted: HealPrediction["predicted"] = first
    ? {
        outcome: "refused",
        reason: first.says,
        gate: first.gate,
        reasonCertain: !unknown || gates.indexOf(unknown) > gates.indexOf(first),
      }
    : unknown
      ? { outcome: "unknown", why: `gate ${unknown.gate} is not decidable from the capture` }
      : { outcome: "planned", how: coincident ? "connect" : ducts === 2 ? "union" : "extend" };
  return { request: { kind: "join", end: keyA, other: keyB }, gates, predicted };
}
