import { expect, test } from "vite-plus/test";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { commandLeafRefusal } from "../src/bridge.ts";

test("nonempty provenance cannot authorize another command's Internal leaf", () => {
  const catalog = linkedCatalog().entries;
  const owner = [...catalog.values()].find(
    (entry) =>
      entry.key.startsWith("command:") &&
      entry.uses.some((use) => catalog.get(typeof use === "string" ? use : use.key)?.internal),
  )!;
  expect(owner).toBeDefined();
  const leaf = owner.uses
    .map((use) => (typeof use === "string" ? use : use.key))
    .find((key) => catalog.get(key)?.internal)!;
  expect(commandLeafRefusal(leaf, owner.key.slice(8))).toBeNull();
  expect(commandLeafRefusal(leaf, "page.publish")).toContain("does not declare");
  expect(commandLeafRefusal(leaf, undefined)).toContain("does not declare");
  expect(commandLeafRefusal("host.ops.catalog", undefined)).toBeNull();
});

test("the catalog and Do routes own distinct private ribbon operations", () => {
  expect(commandLeafRefusal("revit.read.commands.list", "route:capabilities.find")).toBeNull();
  expect(commandLeafRefusal("revit.apply.command.execute", "route:capabilities.act")).toBeNull();
  expect(commandLeafRefusal("revit.apply.command.execute", "route:capabilities.find")).toContain(
    "does not declare",
  );
  expect(
    commandLeafRefusal("revit.apply.command.execute", "revit.apply.command.execute"),
  ).toContain("does not declare");
});

import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { Effect } from "effect";
import { operationDefinition, requireEligibleCaller } from "../src/gateway-catalog.ts";
import { pea } from "./callers.ts";
import { detachedBridge } from "./effect-test.ts";

test("the gateway joins Navigate and Handoff to the catalog bound by Revit", async () => {
  const session = "find-session";
  const keys = [
    "revit.context.navigate",
    "revit.apply.command.execute",
    "revit.apply.family.place",
  ];
  const bridge = detachedBridge({
    invoke: () =>
      Effect.succeed({
        value: { hostContractVersion: HOST_CONTRACT_VERSION, keys },
        target: { session, document: null },
      }),
  });
  const target = {
    sessionId: session,
    processId: 7,
    processStartUtcUnixMs: 1000,
    buildStamp: null,
  };
  const rows = await Promise.all(keys.map((key) => operationDefinition(key, bridge, target)));
  expect(rows.map((row) => row.effect)).toEqual(["Navigate", "Handoff", "ModelWrite"]);
  expect(rows[2]?.principal).toEqual(["human"]);
});

test("every advertised native preview admits a direct Pea call and agrees with C# metadata", () => {
  for (const op of hostOpCatalog)
    for (const column of ["rollsBack", "intent", "usesTransactions"])
      expect(op, op.key).not.toHaveProperty(column);
  const previews = hostOpCatalog.filter((op) => op.key.endsWith(".preview"));
  // ducts.apply.preview became the Read ducts.apply.plan (V1, 0d237121).
  expect(previews.map((op) => op.key).sort()).toEqual([
    "ducts.assign-fan.preview",
    "ducts.heal.preview",
    "revit.apply.parameter-links.preview",
  ]);
  for (const op of previews) {
    // The effect is the handler's scope. The parameter-links preview opens no transaction, so it
    // takes no scope and is a Read; the two duct previews rehearse inside a rollback.
    const rehearses = op.key !== "revit.apply.parameter-links.preview";
    expect(op.effect, op.key).toBe(rehearses ? "TransactRead" : "Read");
    expect(op.internal, op.key).toBe(false);
    expect(commandLeafRefusal(op.key, undefined)).toBeNull();
    expect(() =>
      requireEligibleCaller({ ...op, principal: ["human", "pea"] }, pea(), "/call"),
    ).not.toThrow();
  }
});
