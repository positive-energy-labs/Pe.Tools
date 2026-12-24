export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type CellKind<T = unknown, Row = unknown> = {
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
    const changes = [...new Set([...was.keys(), ...now.keys()])].flatMap((key) =>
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
