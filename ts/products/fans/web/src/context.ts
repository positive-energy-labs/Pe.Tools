import type { z } from "zod";
import { hostRead } from "@pe/host-contracts/agent/route";
import { fansDocumentSchema } from "@pe/fans-contract/fans";
import { product } from "@pe/fans-contract/product";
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

export type FansCalcData = NonNullable<z.output<typeof calc.output>["value"]>["data"];
export type FansWorkDoc = z.output<typeof fansDocumentSchema>;
