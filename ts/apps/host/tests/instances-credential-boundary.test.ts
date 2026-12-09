import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { admitCrossing, mintContext, retireContext } from "../src/control.ts";
import { readRequestIdentity, type IdentityOptions } from "../src/request-identity.ts";

const options: IdentityOptions = {
  port: () => 5180,
  frontendOrigin: undefined,
};
const headers = { host: "127.0.0.1:5180", "x-pe-origin": "human" };
const target = { kind: "sdk-session", selection: { pid: 4242 } } as const;

test("Instances actions require a Host-minted caller even on loopback", async () => {
  const anonymous = await readRequestIdentity(
    headers,
    "/actions",
    options,
    "GET",
    false,
    "127.0.0.1",
  );
  if (!("caller" in anonymous)) throw new Error("Expected an anonymous loopback caller");
  expect(anonymous.caller).toEqual({ kind: "anonymous" });
  expect(() => admitCrossing(anonymous.caller, target, "/actions")).toThrow(
    expect.objectContaining({ refusal: expect.objectContaining({ code: "context.missing" }) }),
  );

  const token = mintContext({ kind: "human", via: "cli" });
  const credential = { ...headers, [HOST_CONTEXT_HEADER]: reveal(token) };
  try {
    const identity = await readRequestIdentity(
      credential,
      "/actions",
      options,
      "GET",
      false,
      "127.0.0.1",
    );
    if (!("caller" in identity)) throw new Error("Expected the terminal caller");
    expect(identity.caller).toEqual({ kind: "human", via: "cli" });
    expect(admitCrossing(identity.caller, target, "/actions")).toEqual({ kind: "human" });
  } finally {
    retireContext(token);
  }
  expect(
    await readRequestIdentity(credential, "/actions", options, "GET", false, "127.0.0.1"),
  ).toMatchObject({
    refusal: { code: "context.unknown" },
  });
});
