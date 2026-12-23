export class OutsideTable extends Error {
  override readonly name = "OutsideTable";
}

function bracket(axis: readonly number[], at: number): readonly [number, number, number] {
  const upper = axis.findIndex((value) => value >= at);
  if (upper < 0 || at < axis[0]!)
    throw new OutsideTable(`${at} is outside ${axis[0]} to ${axis.at(-1)}`);
  if (axis[upper] === at) return [upper, upper, 0];
  const low = axis[upper - 1]!;
  return [upper - 1, upper, (at - low) / (axis[upper]! - low)];
}

export function interpolate(axis: readonly number[], values: readonly number[], at: number) {
  const [low, high, share] = bracket(axis, at);
  return values[low]! + share * (values[high]! - values[low]!);
}

export function interpolateGrid(
  rows: readonly number[],
  columns: readonly number[],
  values: readonly (readonly number[])[],
  row: number,
  column: number,
) {
  const [low, high, share] = bracket(rows, row);
  const at = (index: number) => interpolate(columns, values[index]!, column);
  return at(low) + share * (at(high) - at(low));
}
