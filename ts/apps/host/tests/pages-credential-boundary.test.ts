import { documentKeySchema } from "@pe/host-contracts/agent";
import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { admitScript } from "../src/gateway-catalog.ts";
import {
  contextCallerOf,
  loadOffItsPage,
  mintPageDoor,
  mintPageLoad,
  OPAQUE_ORIGIN,
  opaqueAdmitted,
  PAGE_LOAD_HEADER,
  pageLoadOf,
} from "../src/page-identity.ts";

const docKey = documentKeySchema.parse("doc-page-boundary");
const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
const page = "page:@ductkit/pages/tour";

test("an opaque browser needs a minted Page load and can act only through its Page door", () => {
  const browser = { origin: OPAQUE_ORIGIN, "x-pe-origin": "human" };
  expect(opaqueAdmitted(browser, "/actions", "POST")).toBe(false);
  const load = mintPageLoad(page, null);
  expect(opaqueAdmitted({ ...browser, [PAGE_LOAD_HEADER]: reveal(load) }, "/actions", "POST")).toBe(
    true,
  );
  const resolved = pageLoadOf(findCredential(reveal(load)));
  expect(resolved).toMatchObject({ page, target: null });
  const pageCaller = {
    kind: "page" as const,
    page,
    load: { document: null, expiresAt: resolved!.issuedAt + resolved!.lifetimeMs },
  };
  expect(loadOffItsPage(pageCaller, "/pages/ductkit--tour/act")).toBeNull();
  expect(loadOffItsPage(pageCaller, "/actions")).toContain("/pages/ductkit--tour/");
  expect(() => admitScript(pageCaller, { key: docKey, fence }, "/actions", false)).toThrow(
    expect.objectContaining({ problem: "page.use-page-door" }),
  );
});

test("a Page door grants one request context and retires it after forwarding", () => {
  const door = mintPageDoor(page);
  const raw = reveal(door.token);
  try {
    expect(contextCallerOf(raw)).toEqual({ kind: "page", page });
    expect(admitScript(door.caller, { key: docKey, fence }, "/actions", false)).toEqual([
      { kind: "document", key: docKey },
    ]);
  } finally {
    door.retire();
  }
  expect(contextCallerOf(raw)).toBeUndefined();
});
