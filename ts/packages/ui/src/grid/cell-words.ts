import type { RevitDetailParameterValues } from "@pe/host-contracts/generated";
import type { CanonicalTarget, Change } from "@pe/host-contracts/agent";
import {
  canonicalTargetSchema,
  measuredValueSchema,
} from "@pe/host-contracts/agent/canonical-target";
import { isRecord } from "@pe/host-contracts/agent/route-doc";
import { plainKind, sayValue, spaced, type CellKind } from "@pe/host-contracts/agent/cell-kind";
import { decode, subjectName } from "@pe/host-contracts/agent/subject-ref";
type Path = readonly (string | number)[];
export type NameOf = (subject: string) => string | null | undefined;
export interface CellWords {
  readonly label: (path: Path, row?: readonly string[]) => string;
  readonly kind: (path: Path) => CellKind;
}

const UNIT_RE = /^autodesk\.unit\.unit:([^-]+)-[\d.]+$/;
const unitLabel = (unit: string): string => {
  const name = UNIT_RE.exec(unit)?.[1];
  return name
    ? name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase())
    : unit;
};

export function formatParameterValue(
  value: unknown,
  du?: RevitDetailParameterValues.Res.ParameterTarget["displayUnit"],
) {
  if (typeof value === "string") return value;
  const measured = measuredValueSchema.safeParse(value).data;
  if (!measured) return value == null ? "" : sayValue(value);
  const { display, value: raw, unit } = measured;
  const label = (du?.typeId === unit && (du.symbol || du.label)) || unitLabel(unit);
  return display ?? (label ? `${raw} ${label}` : raw);
}

const parameterValueKind: CellKind = {
  display: (value) => formatParameterValue(value) || "blank",
  parse: plainKind.parse,
  same: plainKind.same,
};

function parseCanonicalTargetKey(key: string): CanonicalTarget | null {
  try {
    const p: unknown = JSON.parse(key);
    if (!Array.isArray(p) || p.length !== 4) return null;
    const [ownerKind, stableTargetId, parameterId, scope] = p;
    return (
      canonicalTargetSchema.safeParse({ ownerKind, stableTargetId, parameterId, scope }).data ??
      null
    );
  } catch {
    return null;
  }
}

export function parameterWords(nameOf: NameOf = () => null): CellWords {
  return {
    kind: () => parameterValueKind,
    label: (path, row = []) => {
      if (!path.length || (path.length === 1 && path[0] === "targets"))
        return ["Parameter values", ...row].filter(Boolean).join(" · ");
      const [head, rawKey, ...rest] = path;
      const target =
        head === "targets" && rawKey !== undefined ? parseCanonicalTargetKey(String(rawKey)) : null;
      if (!target) return [...path, ...row].map((p) => spaced(String(p))).join(" · ");
      const { scope, stableTargetId: id, parameterId } = target;
      const code = `UniqueId:${id}`;
      const subject = nameOf(id) ?? nameOf(code) ?? (decode(code).ok ? subjectName(code) : id);
      const [named, ...more] = row;
      const param = named ? `${named} (${scope})` : `${scope} parameter ${parameterId}`;
      return [subject, param, ...rest.map((p) => spaced(String(p))), ...more]
        .filter(Boolean)
        .join(" · ");
    },
  };
}
interface Field {
  readonly path: readonly string[];
  readonly value: unknown;
  readonly edit?: Change;
  readonly suggestion?: Change;
  readonly parameterName?: string;
  readonly target?: CanonicalTarget;
}
export function fieldsOf(node: unknown, path: readonly string[] = []): Field[] {
  if (node === undefined) return [];
  if (!isRecord(node) || (path.length && !Object.keys(node).length)) return [{ path, value: node }];
  if (path.length && ("edit" in node || "suggestion" in node)) {
    const edit = (node.edit ?? undefined) as Change | undefined;
    const name = node.name || (isRecord(node.observed) && node.observed.parameterName);
    return [
      {
        path,
        value: edit?.delete ? "cleared" : edit?.value,
        edit,
        suggestion: node.suggestion as Change | undefined,
        target: canonicalTargetSchema.safeParse(node.target).data,
        parameterName: typeof name === "string" ? name : undefined,
      },
    ];
  }
  return Object.entries(node).flatMap(([key, value]) => fieldsOf(value, [...path, key]));
}

export type Proposal = Field & {
  path: readonly [string, ...string[]];
  suggestion: Change;
};
export function proposals(doc: unknown): readonly (readonly Proposal[])[] {
  const items = fieldsOf(doc).filter((f): f is Proposal => !!f.suggestion);
  const groups = new Map<string, Proposal[]>();
  for (const item of items) {
    const key = item.suggestion.gesture ?? item.suggestion.at ?? "";
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}
