import type { RulingEvidence, RulingReview } from "@pe/ducts-contract/duct-systems/ducts-read";
import type { decisionsCommands, RecordedStanding } from "@pe/host-contracts/agent/decision";
import type { DecisionKey, DecisionSubject } from "@pe/host-contracts/agent/decision-key";
import type { z } from "zod";
import { elementLabeler } from "./element-label.ts";
import { endOfSubject, rulingDecision, subjectOfEnd } from "./rulings.ts";
import { JOIN_KEY } from "./calc/inputs.ts";
import type { DuctSnapshot } from "./types.ts";

export const DUCT_ENDS = "ducts.ends";
const CALC = "ducts.ruled-ends@1";
export const AXES: readonly string[] = ["x", "y", "z"];

type Values = NonNullable<RulingEvidence["fingerprints"]>[DecisionSubject];
type Element = DuctSnapshot["nodes" | "segments"][number];
const feet = (value: number | null = null) => ({ value, unit: "ft" });

function valuesAt(element: Element, port: string | undefined) {
  const ports = element.connectors.filter(({ index }) => !port || index === Number(port));
  const [only] = ports;
  if (port && !only) return null;
  const each = (words: readonly string[]) => ({ value: [...new Set(words)].sort().join(", ") });
  const values: Values = { size: each(ports.map(({ size }) => size)) };
  if ("lengthFt" in element) values.length = feet(element.lengthFt);
  if (port) AXES.forEach((axis, i) => (values[axis] = feet(only?.point[i])));
  return { air: each(ports.map((at) => at.classification ?? "unclassified")), values };
}

export const endsOf = ({ subject, pair }: DecisionKey) => (pair ? [subject, pair] : [subject]);

export function ductEnds(snapshot: Pick<DuctSnapshot, "nodes" | "segments">) {
  const elements: Element[] = [...snapshot.nodes, ...snapshot.segments];
  const byUniqueId = new Map(elements.map((element) => [element.uniqueId, element]));
  const name = elementLabeler(snapshot);
  const read = (code: DecisionSubject) => {
    const [uniqueId = "", port] = endOfSubject(code)?.split(":") ?? [];
    const element = byUniqueId.get(uniqueId);
    const at = element && valuesAt(element, port);
    return at ? { label: `${name(element.id)} · #${element.id}`, ...at } : null;
  };
  return {
    read,
    ports: () =>
      elements.flatMap((element) =>
        element.connectors.map(({ index }) => ({
          end: subjectOfEnd(`${element.uniqueId}:${index}`),
          values: valuesAt(element, String(index))?.values ?? null,
        })),
      ),
    evidence(key: DecisionKey): RulingEvidence | null {
      const covers = endsOf(key);
      const rows = covers.flatMap((subject) => {
        const row = read(subject);
        return row ? [{ subject, ...row }] : [];
      });
      if (rows.length < covers.length) return null;
      return {
        basis: {
          inputs: rows.map(({ subject, air }) => ({
            reading: DUCT_ENDS,
            subject,
            values: { air },
          })),
          covers,
          calc: CALC,
        },
        fingerprints: Object.fromEntries(rows.map(({ subject, values }) => [subject, values])),
      };
    },
  };
}

export function joinDecision(
  snapshot: Pick<DuctSnapshot, "nodes" | "segments">,
  pair: readonly [string, string],
  why = "",
) {
  const byId = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
  const key = rulingDecision("assumptions", JOIN_KEY(byId, pair));
  const { read, evidence } = ductEnds(snapshot);
  const label = `${endsOf(key)
    .map((e) => read(e)?.label)
    .join(" and ")} treated as joined`;
  return { kind: "value" as const, key, label, value: "connect", why, ...evidence(key) };
}

type Send = (
  input: z.output<(typeof decisionsCommands)["decisions.record"]["input"]>,
) => Promise<string | null>;

const recordAgain = (
  { inEffect }: RecordedStanding,
  key: DecisionKey,
  label: string,
  evidence: RulingEvidence,
  saw: readonly string[],
  record: Send,
) => {
  const held = inEffect?.decision;
  if (held?.kind !== "value") return Promise.resolve("This ruling is no longer recorded.");
  const { value, unit, why, citations } = held;
  return record({
    decision: { kind: "value", key, label, value, unit, why, citations, ...evidence },
    saw: [...saw],
  });
};

export const keepRuling = (
  standing: RecordedStanding,
  label: string,
  now: RulingEvidence,
  record: Send,
) => recordAgain(standing, standing.key, label, now, standing.replaces, record);

export async function rebindRuling(
  standing: RecordedStanding,
  labels: { readonly from: string; readonly to: string },
  { key, to, saw, held, now }: NonNullable<RulingReview["rebind"]>,
  record: Send,
) {
  const unwritten = held ? null : await recordAgain(standing, key, labels.to, now, saw, record);
  if (unwritten) return unwritten;
  const left = await record({
    decision: { kind: "withdrawal", key: standing.key, label: labels.from, why: `Moved to ${to}` },
    saw: [...standing.replaces],
  });
  return left && `It is recorded on ${to}, but it is still recorded here too. ${left}`;
}
