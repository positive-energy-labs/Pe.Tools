/** Absence decodes separately from an empty snapshot and preserves strict native timestamps. */
import { expect, it } from "vite-plus/test";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { fansCalcData } from "@pe/fans-contract/fans-read";
import { snapshot as networkSnapshot } from "@pe/ducts-domain/test-fixture";
import { EMPTY_SNAPSHOT } from "@pe/ducts-web/calc/scoped-snapshot";

it("decodes absence separately and keeps native timestamp validation strict", () => {
  expect(fansCalcData.shape.calcSnapshot.parse({ kind: "absent" })).toEqual({ kind: "absent" });
  expect(fansCalcData.shape.calcSnapshot.safeParse(EMPTY_SNAPSHOT).success).toBe(false);
  const native = {
    ...networkSnapshot,
    document: { ...networkSnapshot.document, readAt: "2026-11-04T13:25:39.031595+00:00" },
  };
  expect(nativeResponseSchema("ducts.snapshot.walk").safeParse(native).success).toBe(true);
  expect(fansCalcData.shape.calcSnapshot.safeParse(native).success).toBe(true);
});
