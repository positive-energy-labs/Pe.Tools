import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { admitCrossing, callerOf, mintContext, retireContext } from "../src/page-identity.ts";

const local = { kind: "local" } as const;
const headers = { host: "127.0.0.1:5180", "x-pe-origin": "human" };
const target = { kind: "sdk-session", selection: { pid: 4242 } } as const;

test("Instances actions require a Host-minted caller even on loopback", () => {
  const anonymous = callerOf(local, headers);
  if (!("caller" in anonymous)) throw new Error("Expected an anonymous loopback caller");
  expect(anonymous.caller).toEqual({ kind: "anonymous" });
  expect(() => admitCrossing(anonymous.caller, target, "/actions")).toThrow(
    expect.objectContaining({ problem: "context.missing" }),
  );

  const token = mintContext({ kind: "human", via: "cli" });
  const credential = { ...headers, [HOST_CONTEXT_HEADER]: reveal(token) };
  try {
    const identity = callerOf(local, credential);
    if (!("caller" in identity)) throw new Error("Expected the terminal caller");
    expect(identity.caller).toEqual({ kind: "human", via: "cli" });
    expect(admitCrossing(identity.caller, target, "/actions")).toEqual({ kind: "human" });
  } finally {
    retireContext(token);
  }
  expect(callerOf(local, credential)).toMatchObject({
    refusal: { code: "context.unknown" },
  });
});
