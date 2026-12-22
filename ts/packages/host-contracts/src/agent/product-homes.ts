import type { CellKey } from "./work-schema.ts";
import { entities, machineFiles, ownerBlobs } from "../../generated/native-homes.generated.ts";
import { SETTING_TIERS, type SettingTier } from "./tiered-setting.ts";
import type { Placement } from "./slots/sheet.ts";

const made: unique symbol = Symbol("declared home");

export type { CellKey } from "./work-schema.ts";
type HomeCost = {
  readonly readsPerCommand: string;
  readonly placesThatCanDisagree: string;
  readonly setupBeforeFirstUse: string;
  readonly writeBorrows: string;
  readonly sizeLimit: string;
  readonly seenInRevit: string;
};
export type Home<Takes extends CellKey = CellKey> = {
  readonly [made]: "home";
  readonly kind: string;
  readonly rung: 3 | 4 | 5 | 6 | null;
  readonly key: string;
  readonly cost: HomeCost;
  readonly takes: readonly Takes[];
  readonly place: (cell: string) => Placement;
  readonly settingCells?: readonly string[];
  readonly read?: "product";
};
export type OwnedHome = Home & { readonly owner: string };
type NativeHome<Prefix extends string> = {
  readonly [made]: "native";
  readonly key: `${Prefix}:${string}`;
};
export const ownerBlob = (name: keyof typeof ownerBlobs): NativeHome<"owner-blob"> => ({
  [made]: "native",
  key: ownerBlobs[name],
});
export const entity = (name: keyof typeof entities): NativeHome<"entity"> => ({
  [made]: "native",
  key: entities[name],
});
export const machineFileHandle = (name: keyof typeof machineFiles): NativeHome<"machine-file"> => ({
  [made]: "native",
  key: machineFiles[name],
});

export const homeFile = (
  owner: string,
  tiers: readonly SettingTier[] = SETTING_TIERS,
  paths: Readonly<Record<string, readonly string[]>> = {},
): Home<"route"> => ({
  [made]: "home",
  kind: "home-file",
  rung: 3,
  key: `home-file:${owner}`,
  takes: ["route"],
  settingCells: Object.keys(paths),
  place: (cell) => ({ at: "setting", owner, path: paths[cell] ?? cell.split("."), tiers }),
  cost: {
    readsPerCommand: "One file per tier",
    placesThatCanDisagree: "One per tier: default, firm and document",
    setupBeforeFirstUse: "A firm home, for the firm tier only",
    writeBorrows: "Project Information, for the document tier only",
    sizeLimit: "256 KiB for the document tier",
    seenInRevit: "Nothing",
  },
});
export const productRead = <H extends Home>(home: H): H & { readonly read: "product" } => ({
  ...home,
  read: "product",
});
export const revitEntity = (declared: NativeHome<"entity">): Home<"subject"> => ({
  [made]: "home",
  kind: "revit-entity",
  rung: 4,
  key: declared.key,
  takes: ["subject"],
  place: () => ({ at: "store", store: declared.key }),
  cost: {
    readsPerCommand: "One per element",
    placesThatCanDisagree: "One per element",
    setupBeforeFirstUse: "A schema, which can never gain a field",
    writeBorrows: "The element",
    sizeLimit: "One versioned JSON text per element",
    seenInRevit: "Nothing; Revit's calculation reads it",
  },
});
export const familyParameter = (slot: string): Home<"subject"> => ({
  [made]: "home",
  kind: "family-parameter",
  rung: 5,
  key: `parameter:${slot}`,
  takes: ["subject"],
  place: () => ({ at: "parameter", parameter: slot }),
  cost: {
    readsPerCommand: "One per element",
    placesThatCanDisagree: "One per element; a person can edit it in Revit",
    setupBeforeFirstUse: "None; the family already has it",
    writeBorrows: "The element",
    sizeLimit: "One value",
    seenInRevit: "The value, in Properties, tags and schedules",
  },
});
export const documentRecord = (declared: NativeHome<"owner-blob">): Home => ({
  [made]: "home",
  kind: "document-record",
  rung: 6,
  key: declared.key,
  takes: ["route", "name", "subject"],
  place: () => ({ at: "store", store: declared.key }),
  cost: {
    readsPerCommand: "One, the whole record",
    placesThatCanDisagree: "One",
    setupBeforeFirstUse: "None; the first write binds one hidden parameter",
    writeBorrows: "Project Information, so one person writes a product's facts between syncs",
    sizeLimit: "256 KiB per record, provisional until measure M1",
    seenInRevit: "Nothing: no tag, filter, schedule or Properties row",
  },
});
export const machineFile = (declared: NativeHome<"machine-file">): Home<never> => ({
  [made]: "home",
  kind: "machine-file",
  rung: null,
  key: declared.key,
  takes: [],
  place: () => ({ at: "local" }),
  cost: {
    readsPerCommand: "One file per subject",
    placesThatCanDisagree: "One per machine",
    setupBeforeFirstUse: "None",
    writeBorrows: "Nothing in the model",
    sizeLimit: "None",
    seenInRevit: "Nothing",
  },
});

export const externalFile = (name: string): Home<"name"> => ({
  [made]: "home",
  kind: "external-file",
  rung: null,
  key: `external-file:${name}`,
  takes: ["name"],
  place: () => ({ at: "store", store: `external-file:${name}` }),
  cost: {
    readsPerCommand: "One named file",
    placesThatCanDisagree: "One per file",
    setupBeforeFirstUse: "Supply the file path",
    writeBorrows: "The file",
    sizeLimit: "File format limit",
    seenInRevit: "Nothing",
  },
});
