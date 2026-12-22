export interface Grid {
  title: string;
  xLabel: string;
  x: readonly number[];
  yLabel?: string;
  y?: readonly number[];
  zLabel?: string;
  z?: readonly number[];
  grid:
    | ReadonlyArray<readonly number[]>
    | readonly number[]
    | ReadonlyArray<ReadonlyArray<readonly number[] | null>>;
}

export type Grids = Readonly<Record<string, Readonly<Record<string, Grid>>>>;

export interface LookupPoint {
  x: number;
  y?: number;
  z?: number;
}

export interface Lookup {
  value: number;
  notes: string[];
  inputs: string;
  at: LookupPoint;
}

export class GridError extends Error {}

function interp1(
  x: number,
  xs: readonly number[],
  ys: readonly number[],
  label: string,
): [number, string?] {
  const last = xs.length - 1;
  if (x < xs[0]! || x > xs[last]!)
    throw new GridError(`${label} ${x} outside table range ${xs[0]}..${xs[last]}`);
  if (x === xs[0]!) return [ys[0]!];
  if (x === xs[last]!) return [ys[last]!];
  for (let k = 0; k < last; k++)
    if (xs[k]! <= x && x <= xs[k + 1]!) {
      const t = (x - xs[k]!) / (xs[k + 1]! - xs[k]!);
      return [ys[k]! + t * (ys[k + 1]! - ys[k]!)];
    }
  throw new GridError(`${label} ${x} is not on an ascending axis`);
}

function bracket(v: number, vs: readonly number[]): { lo: number; hi: number; t: number } {
  const last = vs.length - 1;
  if (v < vs[0]! || v > vs[last]!)
    throw new GridError(`${v} outside table range ${vs[0]}..${vs[last]}`);
  const node = vs.indexOf(v);
  if (node >= 0) return { lo: node, hi: node, t: 0 };
  const k = vs.findIndex((_, i) => i < last && vs[i]! <= v && v <= vs[i + 1]!);
  if (k < 0) throw new GridError(`${v} is not on an ascending axis`);
  return { lo: k, hi: k + 1, t: (v - vs[k]!) / (vs[k + 1]! - vs[k]!) };
}

const isNumbers = (v: unknown): v is number[] =>
  Array.isArray(v) && v.every((n) => typeof n === "number");

function toGrid(raw: unknown, where: string): Grid {
  const g = raw as Partial<Grid> | null;
  if (!g || typeof g !== "object" || typeof g.title !== "string" || !isNumbers(g.x))
    throw new GridError(`${where}: not a grid`);
  const y = g.y ?? undefined;
  const z = g.z ?? undefined;
  const row = (r: unknown) => isNumbers(r) && r.length === g.x!.length;
  const ok =
    z != null
      ? isNumbers(z) &&
        isNumbers(y) &&
        Array.isArray(g.grid) &&
        g.grid.length === z.length &&
        g.grid.every(
          (slice) =>
            Array.isArray(slice) &&
            slice.length === y.length &&
            slice.every((r) => r === null || row(r)) &&
            slice.some((r) => r !== null),
        )
      : y == null
        ? isNumbers(g.grid)
        : isNumbers(y) && Array.isArray(g.grid) && g.grid.length === y.length && g.grid.every(row);
  if (!ok) throw new GridError(`${where}: grid does not match its axes`);
  return {
    title: g.title,
    xLabel: g.xLabel ?? "x",
    x: g.x,
    ...(y == null ? {} : { y, yLabel: g.yLabel ?? "y" }),
    ...(z == null ? {} : { z, zLabel: g.zLabel ?? "z" }),
    grid: g.grid as Grid["grid"],
  };
}

export function toGrids(response: unknown): Grids {
  const tables = (response as { tables?: Record<string, Record<string, unknown>> } | null)?.tables;
  if (!tables || typeof tables !== "object")
    throw new GridError("ducts.tables response has no tables");
  const out: Record<string, Record<string, Grid>> = {};
  for (const [id, results] of Object.entries(tables)) {
    out[id.toUpperCase()] = {};
    for (const [res, raw] of Object.entries(results))
      out[id.toUpperCase()]![res] = toGrid(raw, `${id} ${res}`);
  }
  return out;
}

const round = (v: number) => +v.toPrecision(4);

export function lookupGrid(grid: Grid, x: number, y?: number | null, z?: number | null): Lookup {
  if (grid.x.length > 0 && !Number.isFinite(x))
    throw new GridError(`${grid.xLabel} is not a number`);
  if (grid.x.length === 0) {
    const v = (grid.grid as number[])[0];
    if (v == null) throw new GridError(`${grid.title} has no value`);
    return { value: v, notes: [], inputs: "constant", at: { x } };
  }
  const notes: string[] = [];
  const note = (n?: string) => n && !notes.includes(n) && notes.push(n);
  const xLabel = grid.xLabel;
  const yLabel = grid.yLabel ?? "y";
  if (!grid.y) {
    if (y != null || z != null) throw new GridError(`${grid.title} takes ${xLabel} only`);
    const [value, n] = interp1(x, grid.x, grid.grid as number[], xLabel);
    note(n);
    return { value, notes, inputs: `${xLabel}=${round(x)}`, at: { x } };
  }
  if (y == null || !Number.isFinite(y)) throw new GridError(`${grid.title} needs ${yLabel}`);
  const plane = (rows: (number[] | null)[], where = "") => {
    const ys: number[] = [];
    const column: number[] = [];
    rows.forEach((row, k) => {
      if (!row) return;
      const [v, n] = interp1(x, grid.x, row, xLabel);
      note(n);
      ys.push(grid.y![k]!);
      column.push(v);
    });
    const [v, n] = interp1(y, ys, column, yLabel);
    note(n && `${n}${where}`);
    return { value: v, y };
  };
  if (!grid.z) {
    if (z != null) throw new GridError(`${grid.title} takes ${xLabel} and ${yLabel} only`);
    const { value, y: atY } = plane(grid.grid as number[][]);
    return {
      value,
      notes,
      inputs: `${xLabel}=${round(x)}, ${yLabel}=${round(y)}`,
      at: { x, y: atY },
    };
  }
  const zLabel = grid.zLabel ?? "z";
  if (z == null || !Number.isFinite(z)) throw new GridError(`${grid.title} needs ${zLabel}`);
  const slices = grid.grid as (number[] | null)[][];
  const { lo, hi, t } = bracket(z, grid.z);
  const a = plane(slices[lo]!, ` (${zLabel} ${grid.z[lo]})`);
  const b = hi === lo ? a : plane(slices[hi]!, ` (${zLabel} ${grid.z[hi]})`);
  return {
    value: a.value + t * (b.value - a.value),
    notes,
    inputs: `${xLabel}=${round(x)}, ${yLabel}=${round(y)}, ${zLabel}=${round(z)}`,
    at: { x, y: a.y + t * (b.y - a.y), z },
  };
}

// TODO: 2026-12-21 Compare interior low-flow interpolation with licensed DFDB results before claiming parity between nodes.
export function lookupBranchLoss(grid: Grid, x: number, y: number): Lookup {
  const end = grid.x[1];
  if (end == null || grid.x[0]! <= 0 || x >= end || grid.z || !grid.y)
    return lookupGrid(grid, x, y);
  const normalized: Grid = {
    ...grid,
    grid: (grid.grid as number[][]).map((row) => row.map((c, i) => c * grid.x[i]! ** 2)),
  };
  const found = lookupGrid(normalized, x, y);
  found.value /= found.at.x ** 2;
  found.notes.push(
    "low-flow interpolation on fixed velocity pressure; coefficient restored to branch Pv",
  );
  return found;
}
