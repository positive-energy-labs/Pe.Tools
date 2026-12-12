import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import {
  admitCrossing,
  callerOf,
  mintPageDoor,
  mintPageLoad,
  OPAQUE_ORIGIN,
  PAGE_LOAD_HEADER,
} from "../src/page-identity.ts";

const target = { kind: "host" } as const;
const page = "page:@ductkit/pages/tour";

test("an opaque browser needs a minted Page load and can act only through its Page door", () => {
  const browser = { origin: OPAQUE_ORIGIN, "x-pe-origin": "human" };
  expect(callerOf(browser)).toEqual({ caller: { kind: "anonymous" } });
  const load = mintPageLoad(page, null);
  const identity = callerOf({ ...browser, [PAGE_LOAD_HEADER]: reveal(load) });
  if (!("caller" in identity)) throw new Error("Expected a minted Page caller");
  expect(identity.caller).toMatchObject({ kind: "page", page, load: { document: null } });
  expect(() => admitCrossing(identity.caller, target, "/actions")).toThrow(
    expect.objectContaining({ problem: "page.use-page-door" }),
  );
});

test("a Page door grants one request context and retires it after forwarding", () => {
  const door = mintPageDoor(page, "/pages/ductkit--tour/act");
  const headers = { [HOST_CONTEXT_HEADER]: reveal(door.token), "x-pe-origin": "human" };
  try {
    const identity = callerOf(headers);
    if (!("caller" in identity)) throw new Error("Expected a minted Page door caller");
    expect(identity.caller).toEqual({ kind: "page", page });
    expect(admitCrossing(identity.caller, target, "/actions")).toBeNull();
    expect(callerOf({ ...headers, origin: OPAQUE_ORIGIN })).toMatchObject({
      refusal: { code: "context.unknown" },
    });
  } finally {
    door.retire();
  }
  expect(callerOf(headers)).toMatchObject({ refusal: { code: "context.unknown" } });
});
