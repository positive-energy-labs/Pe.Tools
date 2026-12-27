import type { ActionReceipt, CellProof } from "@pe/host-contracts/agent";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { z } from "zod";

type Verdict = NonNullable<ActionReceipt["targets"]>[number]["state"];
const verdict = (ok?: boolean): Verdict => (ok == null ? "unknown" : ok ? "committed" : "refused");
const apply = "revit.apply.parameter-values";
export function parameterVerdicts(input: unknown, answer: unknown): Verdict[] {
  const request = nativeRequestSchema(apply).safeParse(input).data;
  const body = nativeResponseSchema(apply).safeParse(answer).data;
  if (
    !request ||
    !body ||
    body.dryRun ||
    (body.documentKey != null && body.documentKey !== request.expectedDocumentKey)
  )
    return [];
  return request.edits.map(({ expected }, i) => {
    const row = body.results[i];
    if (row?.index !== i) return "unknown";
    if (!row.ok) return "refused";
    const kept = row.kept;
    return kept &&
      expected &&
      kept.uniqueId === expected.uniqueId &&
      kept.parameterId === expected.parameterId &&
      kept.scope === expected.scope &&
      (!expected.identity || kept.identity?.key === expected.identity.key) &&
      (kept.documentKey == null || kept.documentKey === request.expectedDocumentKey)
      ? "committed"
      : "unknown";
  });
}

export function evidenceFor(step: {
  key: string;
  input: unknown;
  result?: unknown;
}): (proof: CellProof) => Verdict | Verdict[] {
  const { key, input, result } = step;
  switch (key) {
    case apply: {
      const states = parameterVerdicts(input, result);
      return (p) => {
        if (p === "put-back" && states.length) return states;
        return typeof p === "object" && "parameter" in p
          ? (states[p.parameter] ?? "unknown")
          : "unknown";
      };
    }
    case "ducts.put-back": {
      const rows = nativeResponseSchema(key).safeParse(result).data?.values;
      const count = nativeRequestSchema(key).safeParse(input).data?.values.length;
      return () =>
        rows?.length && rows.length === count ? rows.map((r) => verdict(r.putBack)) : "unknown";
    }
    case "ducts.heal": {
      const body = nativeResponseSchema(key).safeParse(result).data;
      const groups = nativeRequestSchema(key).safeParse(input).data?.groups;
      return () =>
        verdict(
          body && !body.previewOnly && groups?.length
            ? groups.every((g) => {
                const row = body.groups.find((r) => r.group === g.group);
                return (
                  row?.outcome === "healed" &&
                  g.items.length > 0 &&
                  g.items.every((i) =>
                    row.items.some((r) => r.key === i.key && r.outcome === "healed"),
                  )
                );
              })
            : undefined,
        );
    }
    case "ducts.apply": {
      const body = nativeResponseSchema(key).safeParse(result).data;
      return (p) => {
        if (!body || body.previewOnly || typeof p !== "object" || !("kind" in p)) return "unknown";
        const row = body.writes.find(
          (w) => w.kind === p.kind && (p.id === undefined || w.id === p.id),
        );
        return verdict(row && (row.outcome === "written" || row.outcome === "unchanged"));
      };
    }
    case "families.apply": {
      const rows = nativeResponseSchema(key).safeParse(result).data?.receipts;
      return (p) => {
        if (typeof p !== "object" || !("families" in p)) return "unknown";
        const found = p.families.map((name) => rows?.find((r) => r.familyName === name));
        return verdict(
          found.every(Boolean)
            ? found.every((r) => r?.success && (!p.converged || r.converged))
            : undefined,
        );
      };
    }
    case "rooms.write": {
      const rows = nativeResponseSchema(key).safeParse(result).data?.cells;
      return (p) =>
        verdict(
          typeof p === "object" && "field" in p
            ? rows?.some(
                (r) => r.uniqueId === p.uniqueId && r.field === p.field && r.value === p.value,
              )
            : undefined,
        );
    }
    case "takeoffs.adopt": {
      const rows = nativeResponseSchema(key).safeParse(result).data?.adopted;
      return (p) =>
        verdict(
          typeof p === "object" && "adopted" in p
            ? rows?.some((r) => r.uniqueId === p.adopted)
            : undefined,
        );
    }
    case "rhvac.sync": {
      const file = z.object({ swapped: z.boolean(), updated: z.number() }).safeParse(result).data;
      return (p) =>
        verdict(
          file && typeof p === "object" && "updated" in p
            ? file.swapped && file.updated === p.updated
            : undefined,
        );
    }
    default:
      return (p) => (p === "success" ? "committed" : "unknown");
  }
}
