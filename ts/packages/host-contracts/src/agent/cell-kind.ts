import { canonicalRouteInput, isRecord } from "./route-doc.ts";
import type { SchemaDomain } from "./slots/domain.ts";
import { decode, subjectName } from "./subject-ref.ts";

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type CellKind<T = unknown, Row = any> = {
  readonly display: (value: T) => string;
  readonly parse: (text: string) => Parsed<T>;
  readonly same: (a: T, b: T) => boolean;
  readonly rows?: {
    readonly of: (value: T) => readonly Row[];
    readonly key: (row: Row) => string;
    readonly kind: CellKind<Row, any>;
  };
};

export type CellChange = {
  readonly path: readonly string[];
  readonly before?: string;
  readonly after?: string;
};

export function diffCell<T, Row>(
  kind: CellKind<T, Row>,
  before: T | undefined,
  after: T | undefined,
  path: readonly string[] = [],
): readonly CellChange[] {
  if (before === undefined && after === undefined) return [];
  const rows = kind.rows;
  if (rows && before !== undefined && after !== undefined) {
    const keyed = (value: T) => new Map(rows.of(value).map((row) => [rows.key(row), row]));
    const [was, now] = [keyed(before), keyed(after)];
    const named = was.size === rows.of(before).length && now.size === rows.of(after).length;
    const changes = !named
      ? []
      : [...new Set([...was.keys(), ...now.keys()])].flatMap((key) =>
          diffCell(rows.kind, was.get(key), now.get(key), [...path, key]),
        );
    if (changes.length) return changes;
  }
  if (before !== undefined && after !== undefined && kind.same(before, after)) return [];
  return [
    {
      path,
      ...(before !== undefined && { before: kind.display(before) }),
      ...(after !== undefined && { after: kind.display(after) }),
    },
  ];
}

export const spaced = (name: string) =>
  name
    .replace(/[/_-]+/g, " ")
    .replace(/([a-z\d])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`)
    .trim();
export function sayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "blank";
  if (typeof value === "string") return decode(value).ok ? subjectName(value) : value;
  if (typeof value !== "object") return String(value as number);
  const said = Array.isArray(value)
    ? value.some((row) => typeof row === "object")
      ? [`${value.length} ${value.length === 1 ? "row" : "rows"}`]
      : value.map(sayValue)
    : Object.entries(value).map(([key, field]) => `${spaced(key)} ${sayValue(field)}`);
  return said.join(", ") || "empty";
}

type Row = { readonly key: string; readonly value: unknown };
const rowKey = (row: unknown) => {
  const { id, key, name } = isRecord(row) ? row : {};
  return sayValue(id ?? key ?? name ?? row);
};
const rowsIn = (value: unknown): readonly Row[] =>
  Array.isArray(value)
    ? value.map((row) => ({ key: rowKey(row), value: row }))
    : isRecord(value)
      ? Object.entries(value).map(([key, field]) => ({ key: spaced(key), value: field }))
      : [];
const alike = (a: unknown, b: unknown) =>
  a === b || (a != null && b != null && canonicalRouteInput(a) === canonicalRouteInput(b));
const rowKind: CellKind<Row, Row> = {
  display: ({ value }) => sayValue(value),
  parse: () => ({ ok: false, reason: "A row is not typed" }),
  same: (a, b) => alike(a.value, b.value),
  rows: {
    of: ({ value }) => rowsIn(value),
    key: ({ key }) => key,
    get kind() {
      return rowKind;
    },
  },
};
export const plainKind: CellKind<unknown, Row> = {
  display: sayValue,
  parse: (text) => ({ ok: true, value: text }),
  same: alike,
  rows: { of: rowsIn, key: ({ key }) => key, kind: rowKind },
};

export function kindOf(domain: SchemaDomain): CellKind {
  if (domain.kind === "object") {
    const [only, ...more] = Object.entries(domain.fields);
    if (!only || more.length) return plainKind;
    const field = kindOf(only[1]);
    return {
      ...plainKind,
      display: (value) => {
        if (!isRecord(value)) return sayValue(value);
        const { [only[0]]: own, ...rest } = value;
        const said = field.display(own);
        return Object.keys(rest).length ? `${said} (${sayValue(rest)})` : said;
      },
      rows: undefined,
    };
  }
  if (domain.kind === "number")
    return {
      ...plainKind,
      display: (value) => [sayValue(value), value != null && domain.unit].filter(Boolean).join(" "),
    };
  if (domain.kind === "enum" && Array.isArray(domain.choices)) {
    const choices: readonly { value: unknown; label: string }[] = domain.choices;
    return {
      ...plainKind,
      display: (value) => choices.find((c) => alike(c.value, value))?.label ?? sayValue(value),
    };
  }
  return plainKind;
}
