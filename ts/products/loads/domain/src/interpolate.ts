export function interpolate(axis: readonly number[], values: readonly number[], at: number) {
  const next = axis.findIndex((value) => value >= at);
  const high = next < 0 ? axis.length - 1 : Math.max(1, next);
  const low = high - 1;
  const share = (at - axis[low]!) / (axis[high]! - axis[low]!);
  return values[low]! + share * (values[high]! - values[low]!);
}

export const interpolateWithin = (axis: readonly number[], values: readonly number[], at: number) =>
  interpolate(axis, values, Math.min(Math.max(at, axis[0]!), axis.at(-1)!));

export const interpolateGrid = (
  rows: readonly number[],
  columns: readonly number[],
  values: readonly (readonly number[])[],
  row: number,
  column: number,
) =>
  interpolate(
    rows,
    values.map((line) => interpolate(columns, line, column)),
    row,
  );

export const stepAt = (axis: readonly number[], values: readonly number[], at: number) =>
  values[
    Math.max(
      0,
      axis.findLastIndex((value) => value <= at),
    )
  ]!;
