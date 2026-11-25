import type { DUCT_PARAMETER_KEYS, DuctsCriteriaCell } from "@pe/ducts-contract/duct-inputs";
import type { product as fans } from "@pe/fans-contract/product";
import type { DuctsApply } from "@pe/host-contracts/generated";
import type { DuctsApplyInput, stagedDucts } from "../ducts.ts";
import type { product } from "../product.ts";

type WorkCell =
  | DuctsCriteriaCell
  | "writeIntent"
  | "assumptions"
  | "rules"
  | "catalogs"
  | "ruleAssignments"
  | "subject"
  | "labelParameter"
  | "workingPhase"
  | "systemColours"
  | "kinds";

type AssertNever<T extends never> = T;
type Declared = keyof typeof product.work.schema.shape;
export type MissingWorkCells = AssertNever<Exclude<WorkCell, Declared>>;
export type UnexpectedWorkCells = AssertNever<Exclude<Declared, WorkCell>>;

/*
 * The apply request mirrors the C# `DuctsApply.Req.Request`. It cannot be derived: host-contracts
 * generates the request as a type and a JSON schema, and neither carries this schema's refinements
 * (UniqueId keys, the pe-server results rule). These pins fail `tsc` when a field or a slot is added
 * on one side only; value shapes still disagree only at runtime.
 */
type SameKeys<A, B> = [keyof A] extends [keyof B]
  ? [keyof B] extends [keyof A]
    ? true
    : false
  : false;
type Slots = NonNullable<DuctsApplyInput["slots"]>;
type Deletes = NonNullable<DuctsApplyInput["storeDeletes"]>;
type Pin<T extends true> = T;
export type RequestMirror = Pin<SameKeys<DuctsApplyInput, DuctsApply.Req.Request>>;
export type SlotMirror = Pin<SameKeys<Slots, DuctsApply.Req.DuctParameterSlotOverrides>>;
export type SlotKeys = Pin<SameKeys<Slots, Record<(typeof DUCT_PARAMETER_KEYS)[number], unknown>>>;
export type DeleteMirror = Pin<SameKeys<Deletes, DuctsApply.Req.DuctStoreDeletes>>;
// @ts-expect-error A request field the C# request lacks is refused.
export type DriftedMirror = Pin<SameKeys<DuctsApplyInput & { noise: 1 }, DuctsApply.Req.Request>>;

/* Every declared cell family is staged for pricing with no list: a cell added to either declaration appears here. */
type Staged = ReturnType<typeof stagedDucts>;
type FanCell = Exclude<keyof typeof fans.work.schema.shape, "writeIntent">;
export type UnstagedFanCells = AssertNever<Exclude<FanCell, keyof Staged>>;
// @ts-expect-error A cell the Fans declaration lacks is not staged.
export type UndeclaredStaged = AssertNever<Exclude<FanCell | "noiseLimit", keyof Staged>>;
export const stagedShapes = (staged: Staged) => {
  const inWg: number | undefined =
    staged.terminalDrops.x && "value" in staged.terminalDrops.x
      ? staged.terminalDrops.x.value.inWg
      : undefined;
  const table: string | undefined =
    staged.rules.x && "value" in staged.rules.x ? staged.rules.x.value.table : undefined;
  return [inWg, table];
};
