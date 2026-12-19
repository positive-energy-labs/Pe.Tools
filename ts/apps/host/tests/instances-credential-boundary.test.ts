import { documentKeySchema } from "@pe/host-contracts/agent";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { admitScript } from "../src/gateway-catalog.ts";
import { contextCallerOf, mintContext, retireContext } from "../src/page-identity.ts";

const docKey = documentKeySchema.parse("doc-instances-boundary");
const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };

test("Instances actions require a Host-minted caller even on loopback", () => {
  expect(contextCallerOf(undefined)).toBeUndefined();
  expect(() =>
    admitScript({ kind: "anonymous" }, { key: docKey, fence }, "/actions", false),
  ).toThrow(expect.objectContaining({ problem: "context.missing" }));

  const token = mintContext({ kind: "human", via: "cli" });
  const raw = reveal(token);
  try {
    const caller = contextCallerOf(raw);
    expect(caller).toEqual({ kind: "human", via: "cli" });
    expect(admitScript(caller!, { key: docKey, fence }, "/actions", false)).toEqual([
      { kind: "document", key: docKey },
    ]);
  } finally {
    retireContext(token);
  }
  expect(contextCallerOf(raw)).toBeUndefined();
});
