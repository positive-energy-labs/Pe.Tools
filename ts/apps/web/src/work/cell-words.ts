import { isRecord, unreviewed, type Change } from "@pe/host-contracts/agent";
import {
  diffCell,
  plainKind,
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

export function cellWords(route: string, nameOf: NameOf = () => null): CellWords {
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
}
export function fieldsOf(node: unknown, path: Path = []): Field[] {
  if (node === undefined) return [];
  if (!isRecord(node) || (path.length && !Object.keys(node).length)) return [{ path, value: node }];
  if (path.length && Object.hasOwn(node, "edit")) {
    const edit = (node.edit ?? undefined) as Change | undefined;
    return [{ path, value: edit?.delete ? "removed" : edit?.value, ...(edit && { edit }) }];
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
    const { path } = (a ?? b)!;
    const [before, after] = [a, b].map((field) =>
      isUnset(field?.value) ? undefined : field!.value,
    );
    if (before === undefined && after === undefined) {
      unset++;
      return [];
    }
    const kind = words.kind(path);
    const changes = diffCell(kind, before, after);
    if (!changes.length) {
      const said = kind.display(before);
      return [{ path, label: words.label(path), before: said, after: said, status: "same" }];
    }
    return changes.map((change) => ({
      ...change,
      path: [...path, ...change.path],
      label: words.label(path, change.path),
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
}
export function proposals(doc: unknown): readonly (readonly Proposal[])[] {
  const groups = new Map<string, Proposal[]>();
  for (const { path, edit } of fieldsOf(doc))
    if (unreviewed(edit)) {
      const id = edit.gesture ?? edit.at ?? "";
      const proposal = { path: path.map(String) as [string, ...string[]], edit };
      groups.set(id, [...(groups.get(id) ?? []), proposal]);
    }
  return [...groups.values()];
}
