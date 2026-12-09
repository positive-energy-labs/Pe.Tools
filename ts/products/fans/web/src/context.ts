import type { z } from "zod";
import { hostRead } from "@pe/agent-contracts/route";
import { fansDocumentSchema } from "@pe/fans-contract/fans";
import { product, type FansCalcEdits } from "@pe/fans-contract/product";
import type { ProductDrawContext } from "@pe/ducts-web/context";
import { lazyFixtures } from "@pe/ducts-web/registry";

const calcValueFixtures = lazyFixtures(() =>
  import("./calc/value-fixtures.ts").then((m) => m.calcValueFixtures),
);
const declared = product.routes.fans;
export const { fields } = declared;
const fixtureRead = hostRead(product.readings.calc.handle, calcValueFixtures);
export const calc = {
  ...fixtureRead,
  ...declared.core,
  fixtures: fixtureRead.fixtures,
  source: fixtureRead.source,
};
export const roster = {
  ...fixtureRead,
  ...declared.reads.roster,
  fixtures: fixtureRead.fixtures,
  source: fixtureRead.source,
};

type FieldsValue = {
  readonly [K in keyof typeof fields]: z.output<(typeof fields)[K]["schema"]>;
} & { readonly selected: readonly { readonly kind: "focus"; readonly id: string }[] };
type CalcData = NonNullable<z.output<typeof calc.output>["value"]>["data"];
type WorkDoc = z.output<typeof fansDocumentSchema>;

export type FansDrawContext = ProductDrawContext<FieldsValue, CalcData, WorkDoc, FansCalcEdits>;
