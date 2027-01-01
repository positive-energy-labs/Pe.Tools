import { expect } from "vite-plus/test";

export interface HoldSnapshot {
  readonly model: {
    readonly title: string;
    readonly modified: boolean;
    readonly elements: number;
    readonly equipment: readonly unknown[];
  };
  readonly pipes: readonly unknown[];
}

export const holdExpectsEdits = (env: NodeJS.ProcessEnv = process.env) =>
  env.PE_HOLD_EXPECT_EDITS === "1";

export function verifyHoldSnapshot(
  before: HoldSnapshot,
  after: HoldSnapshot,
  options: { expectEdits: boolean },
) {
  if (!options.expectEdits) {
    expect(after).toEqual(before);
    return;
  }
  expect(after.model.title).toBe(before.model.title);
  expect(typeof after.model.modified).toBe("boolean");
  expect(typeof after.model.elements).toBe("number");
  expect(Array.isArray(after.model.equipment)).toBe(true);
  expect(Array.isArray(after.pipes)).toBe(true);
}
