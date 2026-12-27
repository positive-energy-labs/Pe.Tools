import {
  checkReading,
  type DecisionSubject,
  type ReadingDeclaration,
  type ReadingValue,
} from "@pe/host-contracts/agent";
import type { ReportRoomChange } from "@pe/rooms-contract/product";

export type ReportRooms = ReadonlyMap<
  DecisionSubject,
  { readonly label: string; readonly values: Readonly<Record<string, ReadingValue>> }
>;

export function reportChanges(
  { fields }: ReadingDeclaration,
  earlier: ReportRooms,
  current: ReportRooms,
): ReportRoomChange[] {
  const declared = Object.entries(fields);
  const whole = (values: Readonly<Record<string, ReadingValue>>) =>
    Object.fromEntries(
      declared.map(([field, { unit }]) => [
        field,
        values[field] ?? { value: null, ...(unit && { unit }) },
      ]),
    );
  return [...new Set([...earlier.keys(), ...current.keys()])].flatMap((id): ReportRoomChange[] => {
    const [before, after] = [earlier.get(id), current.get(id)];
    const { label } = (after ?? before)!;
    const change = { id, label, was: before?.label ?? label, fields: [] };
    if (!before) return [{ ...change, kind: "added" }];
    if (!after) return [{ ...change, kind: "removed" }];
    const check = checkReading({ fields }, whole(before.values), whole(after.values));
    if (check.state === "cant-check") throw Error(`${label}: ${check.reason}`);
    const differ = check.state === "changed" ? [...check.changes] : [];
    return differ.length || change.was !== label
      ? [{ ...change, kind: "changed", fields: differ }]
      : [];
  });
}
