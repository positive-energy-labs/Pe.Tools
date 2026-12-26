import {
  PARAMETER_VALUES_ROUTE,
  canonicalTargetSchema,
  isRecord,
  measuredValueSchema,
  unreviewed,
  type CanonicalTarget,
  type Change,
} from "@pe/host-contracts/agent";
import {
  diffCell,
  plainKind,
  sayValue,
  spaced,
  type CellChange,
  type CellKind,
} from "@pe/host-contracts/agent/cell-kind";
import { decode, subjectName } from "@pe/host-contracts/agent/subject-ref";
import { productCells } from "@pe/product-catalog/contracts";

type Path = readonly (string | number)[];
export type NameOf = (subject: string) => string | null | undefined;
export interface CellWords {
  readonly label: (path: Path, row?: readonly string[]) => string;
  readonly kind: (path: Path) => CellKind;
}

const unitLabel = (unit: string): string => {
  const name = /^autodesk\.unit\.unit:([^-]+)-[\d.]+$/.exec(unit)?.[1];
  if (!name) return unit;
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
};

const parameterValueKind: CellKind = {
  display: (value) => {
    if (value === null || value === undefined || value === "") return "blank";
    const measured = measuredValueSchema.safeParse(value);
    if (measured.success) {
      const { display, value: raw, unit } = measured.data;
      return display ?? (unit ? `${raw} ${unitLabel(unit)}` : raw);
    }
    return sayValue(value);
  },
  parse: (text) => ({ ok: true, value: text }),
  same: plainKind.same,
};

function parseCanonicalTargetKey(key: string): CanonicalTarget | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [ownerKind, stableTargetId, parameterId, scope] = parsed;
    return (
      canonicalTargetSchema.safeParse({ ownerKind, stableTargetId, parameterId, scope }).data ??
      null
    );
  } catch {
    return null;
  }
}

function targetSubjectLabel(stableTargetId: string, nameOf: NameOf): string {
  const uniqueCode = `UniqueId:${stableTargetId}`;
  const named = nameOf(stableTargetId) ?? nameOf(uniqueCode);
  if (named) return named;
  return decode(uniqueCode).ok ? subjectName(uniqueCode) : stableTargetId;
}

function parameterTargetLabel(
  target: CanonicalTarget,
  nameOf: NameOf,
  parameterName?: string | null,
  extra: readonly string[] = [],
): string {
  const subject = targetSubjectLabel(target.stableTargetId, nameOf);
  const param = parameterName
    ? `${parameterName} (${target.scope})`
    : `${target.scope} parameter ${target.parameterId}`;
  return [subject, param, ...extra].filter(Boolean).join(" · ");
}

export function cellWords(route: string, nameOf: NameOf = () => null): CellWords {
  if (route === PARAMETER_VALUES_ROUTE) {
    return {
      kind: () => parameterValueKind,
      label: (path, row = []) => {
        if (path.length === 0 || (path.length === 1 && path[0] === "targets")) {
          return ["Parameter values", ...row].filter(Boolean).join(" · ");
        }
        const [head, rawKey, ...rest] = path;
        if (head === "targets" && rawKey !== undefined) {
          const target = parseCanonicalTargetKey(String(rawKey));
          if (target) {
            const [named, ...more] = row;
            return parameterTargetLabel(target, nameOf, named, [
              ...rest.map((part) => spaced(String(part))),
              ...more,
            ]);
          }
        }
        const parts = path.map((part) => {
          const code = String(part);
          return decode(code).ok ? (nameOf(code) ?? subjectName(code)) : spaced(code);
        });
        const [first = "Parameter values", ...more] = [...parts, ...row].filter(Boolean);
        return [first.charAt(0).toUpperCase() + first.slice(1), ...more].join(" · ");
      },
    };
  }
  const cellOf = ([head]: Path) => productCells(route)?.[String(head)];
  return {
    kind: (path) => cellOf(path)?.kind ?? plainKind,
    label: (path, row = []) => {
      const [head, ...rest] = path[0] === "fields" && path.length > 1 ? path.slice(1) : path;
      const parts = rest.map((part) => {
        const code = String(part);
        return decode(code).ok ? (nameOf(code) ?? subjectName(code)) : spaced(code);
      });
      const cell = cellOf(path)?.label ?? spaced(String(head ?? "This tool"));
      const [first = "", ...more] = [...parts, cell, ...row].filter(Boolean);
      return [first.charAt(0).toUpperCase() + first.slice(1), ...more].join(" · ");
    },
  };
}

interface Field {
  readonly path: Path;
  readonly value: unknown;
  readonly edit?: Change;
  readonly parameterName?: string;
  readonly target?: CanonicalTarget;
}
function fieldsOf(node: unknown, path: Path = []): Field[] {
  if (node === undefined) return [];
  if (!isRecord(node) || (path.length && !Object.keys(node).length)) return [{ path, value: node }];
  if (path.length && Object.hasOwn(node, "edit")) {
    const edit = (node.edit ?? undefined) as Change | undefined;
    const target = canonicalTargetSchema.safeParse(node.target).data;
    const observedName =
      isRecord(node.observed) && typeof node.observed.parameterName === "string"
        ? node.observed.parameterName
        : undefined;
    const parameterName =
      typeof node.name === "string" && node.name.trim() ? node.name : observedName;
    return [
      {
        path,
        value: edit?.delete ? "cleared" : edit?.value,
        ...(edit && { edit }),
        ...(parameterName && { parameterName }),
        ...(target && { target }),
      },
    ];
  }
  return Object.entries(node).flatMap(([key, value]) => fieldsOf(value, [...path, key]));
}

const isUnset = (value: unknown) =>
  value === undefined ||
  (typeof value === "object" && value !== null && !Object.keys(value).length);

export interface WorkRow extends Omit<CellChange, "path"> {
  readonly path: Path;
  readonly label: string;
  readonly status: "same" | "changed" | "left-only" | "right-only";
}
export function workRows(words: CellWords, left: unknown, right: unknown) {
  const [was, now] = [left, right].map(
    (doc) => new Map(fieldsOf(doc).map((field) => [JSON.stringify(field.path), field])),
  ) as [Map<string, Field>, Map<string, Field>];
  let unset = 0;
  const rows = [...new Set([...was.keys(), ...now.keys()])].flatMap((id): WorkRow[] => {
    const [a, b] = [was.get(id), now.get(id)];
    const field = (b ?? a)!;
    const { path } = field;
    const namePrefix = field.parameterName ? [field.parameterName] : [];
    const [before, after] = [a, b].map((item) => (isUnset(item?.value) ? undefined : item!.value));
    if (before === undefined && after === undefined) {
      unset++;
      return [];
    }
    const kind = words.kind(path);
    const changes = diffCell(kind, before, after);
    if (!changes.length) {
      const said = kind.display(before);
      return [
        {
          path,
          label: words.label(path, namePrefix),
          before: said,
          after: said,
          status: "same",
        },
      ];
    }
    return changes.map((change) => ({
      ...change,
      path: [...path, ...change.path],
      label: words.label(path, [...namePrefix, ...change.path]),
      status:
        change.before === undefined
          ? "right-only"
          : change.after === undefined
            ? "left-only"
            : "changed",
    }));
  });
  return { rows, unset };
}

export interface Proposal {
  readonly path: readonly [string, ...string[]];
  readonly edit: Change;
  readonly target?: CanonicalTarget;
  readonly parameterName?: string;
}
export function proposals(doc: unknown): readonly (readonly Proposal[])[] {
  const groups = new Map<string, Proposal[]>();
  for (const { path, edit, target, parameterName } of fieldsOf(doc))
    if (unreviewed(edit)) {
      const id = edit.gesture ?? edit.at ?? "";
      const proposal: Proposal = {
        path: path.map(String) as [string, ...string[]],
        edit,
        ...(target && { target }),
        ...(parameterName && { parameterName }),
      };
      groups.set(id, [...(groups.get(id) ?? []), proposal]);
    }
  return [...groups.values()];
}
