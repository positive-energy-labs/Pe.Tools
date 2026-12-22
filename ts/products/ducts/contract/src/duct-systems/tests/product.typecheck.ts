import type { DUCT_PARAMETER_KEYS, DuctsCriteriaCell } from "../../duct-inputs.ts";
import type { DuctsApply } from "@pe/host-contracts/generated";
import { families, stagedOf, type DuctsApplyInput, type StagedCell } from "../ducts.ts";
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

type SameKeys<A, B> = [keyof A] extends [keyof B]
  ? [keyof B] extends [keyof A]
    ? true
    : false
  : false;
type Slots = NonNullable<DuctsApplyInput["slots"]>;
type Deletes = NonNullable<DuctsApplyInput["storeDeletes"]>;
type Pin<T extends true> = T;
type Proposal = Omit<DuctsApply.Req.Request, "expect">;
export type RequestMirror = Pin<SameKeys<DuctsApplyInput, Proposal>>;
export type SlotMirror = Pin<SameKeys<Slots, DuctsApply.Req.DuctParameterSlotOverrides>>;
export type SlotKeys = Pin<SameKeys<Slots, Record<(typeof DUCT_PARAMETER_KEYS)[number], unknown>>>;
export type DeleteMirror = Pin<SameKeys<Deletes, DuctsApply.Req.DuctStoreDeletes>>;
// @ts-expect-error A request field the C# request lacks is refused.
export type DriftedMirror = Pin<SameKeys<DuctsApplyInput & { noise: 1 }, Proposal>>;

declare const mutant: {
  noiseLimit: Readonly<Record<string, { edit?: { value?: number } | null } | undefined>>;
} | null;
const staged = families(stagedOf, "fans", mutant, ["noiseLimit"]);
export const sones: Record<string, StagedCell<number>> = staged.noiseLimit;
// @ts-expect-error A family the declaration does not name is not staged.
export const absent = staged.terminalDrops;
