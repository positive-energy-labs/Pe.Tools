import type { z } from "zod";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import { product } from "@pe/ducts-contract/product/fans";

export const {
  fields,
  core: calc,
  reads: { roster },
} = product.routes.fans;

export type FansCalcData = z.output<typeof calc.output>["value"];
export type FansWorkDoc = z.output<typeof fansDocumentSchema>;
