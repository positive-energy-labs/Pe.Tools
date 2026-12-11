import type { z } from "zod";
import { hostRead } from "@pe/agent-contracts/route";
import { product } from "@pe/duct-systems-contract/product";
import type { DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import type { ProductDrawContext } from "@pe/ducts-web/context";
import { lazyFixtures } from "@pe/ducts-web/registry";

const fixtures = lazyFixtures(() => import("./value-fixtures.ts"));
const declared = product.routes["duct-systems"];
const withFixture = <R extends { key: string }, F extends { key: string }>(read: R, source: F) => ({
  ...source,
  ...read,
  fixtures: (source as { fixtures?: unknown }).fixtures,
  source: (source as { source?: unknown }).source,
});

export const { fields } = declared;
export const roster = withFixture(
  declared.reads.roster,
  hostRead(product.readings.overview.handle, () => fixtures().then((m) => m.overviewFixtures)),
);
export const network = withFixture(
  declared.reads.network,
  hostRead(product.readings.network.handle, () => fixtures().then((m) => m.networkValueFixtures)),
);
export const pricing = withFixture(
  declared.core,
  hostRead(product.readings.pricing.handle, () => fixtures().then((m) => m.pricingFixtures)),
);

type RawFieldsValue = {
  readonly [K in keyof typeof fields]: z.output<(typeof fields)[K]["schema"]>;
};
type FieldsValue = Omit<RawFieldsValue, "layers" | "picture"> & {
  readonly selected: readonly { readonly kind: "focus"; readonly id: string }[];
  readonly picture: string;
  readonly layers: "default" | readonly string[];
};
type PricingData = NonNullable<z.output<typeof pricing.output>["value"]>["data"];
type RosterData = NonNullable<z.output<typeof roster.output>["value"]>["data"];
type WorkDoc = z.output<typeof product.work.schema>;
/** A Work cell as `cells.at` hands it (the app's `workCellAt`): what this screen reads of it. */
type CellHandle = {
  readonly value: { readonly edit?: { readonly value?: unknown; readonly by?: "human" | "pea" } };
  readonly refusal: string | null;
  stage(value: unknown, history?: { label?: string }): Promise<{ message: string } | null>;
  clear(history?: { label?: string }): Promise<{ message: string } | null>;
};

export type DuctsDrawContext = ProductDrawContext<
  FieldsValue,
  PricingData,
  WorkDoc,
  DuctsCalcEdits,
  CellHandle
>;
export type DuctsReads = Omit<DuctsDrawContext, "value">;
export type DuctsSystemsContext = DuctsReads &
  Pick<ProductDrawContext<FieldsValue, RosterData, WorkDoc, DuctsCalcEdits, CellHandle>, "value">;
