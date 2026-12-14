import type { z } from "zod";
import { hostRead } from "@pe/host-contracts/agent/route";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import { product } from "@pe/ducts-contract/product/fans";
import { lazyFixtures, withReadFixtures } from "../fixture-registry.ts";

const calcValueFixtures = lazyFixtures(() =>
  import("./calc/value-fixtures.ts").then((m) => m.calcValueFixtures),
);
const declared = product.routes.fans;
export const { fields } = declared;
const fixtureRead = hostRead(product.readings.calc.handle, calcValueFixtures);
export const calc = withReadFixtures(declared.core, fixtureRead);
export const roster = withReadFixtures(declared.reads.roster, fixtureRead);

export type FansCalcData = z.output<typeof calc.output>["value"];
export type FansWorkDoc = z.output<typeof fansDocumentSchema>;
