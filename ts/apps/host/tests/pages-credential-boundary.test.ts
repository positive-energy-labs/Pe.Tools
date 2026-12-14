import { documentKeySchema } from "@pe/host-contracts/agent";
import { maskSerializedSecrets } from "../src/receipt-export.ts";

import { credentialRegistry, diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { admitScript } from "../src/gateway-catalog.ts";
import {
  contextCallerOf,
  loadOffItsPage,
  mintContext,
  mintPageDoor,
  mintPageLoad,
  OPAQUE_ORIGIN,
  opaqueAdmitted,
  PAGE_LOAD_HEADER,
  pageLoadOf,
  retireContext,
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
  const resolved = pageLoadOf(credentialRegistry.find(reveal(load)));
  expect(resolved).toMatchObject({ page, target: null });
  const pageCaller = {
    kind: "page" as const,
    page,
    load: { document: null, expiresAt: resolved!.issuedAt + resolved!.lifetimeMs },
  };
  expect(loadOffItsPage(pageCaller, "/pages/ductkit--tour/act")).toBeNull();
  expect(loadOffItsPage(pageCaller, "/pages/ductkit--other/events")).toContain(
    "/pages/ductkit--tour/",
  );
  expect(loadOffItsPage(pageCaller, "/actions")).toContain("/pages/ductkit--tour/");
  expect(() => admitScript(pageCaller, { key: docKey, fence }, "/actions", false)).toThrow(
    expect.objectContaining({ problem: "page.use-page-door" }),
  );
});

test("overlapping Page doors and terminal contexts have independent credential slots", () => {
  const door = mintPageDoor(page);
  const raw = reveal(door.token);
  const otherPage = "page:@ductkit/pages/other";
  const otherDoor = mintPageDoor(otherPage);
  const otherRaw = reveal(otherDoor.token);
  const terminal = mintContext({ kind: "human", via: "cli" });
  const terminalRaw = reveal(terminal);
  const otherTerminal = mintContext({ kind: "human", via: "local" });
  try {
    expect(contextCallerOf(raw)).toEqual({ kind: "page", page });
    expect(admitScript(door.caller, { key: docKey, fence }, "/actions", false)).toEqual([
      { kind: "document", key: docKey },
    ]);
    expect(contextCallerOf(terminalRaw)).toEqual({ kind: "human", via: "cli" });
    expect(contextCallerOf(reveal(otherTerminal))).toEqual({ kind: "human", via: "local" });
    door.retire();
    expect(credentialRegistry.find(raw)).toBeUndefined();
    expect(contextCallerOf(otherRaw)).toEqual({ kind: "page", page: otherPage });
  } finally {
    door.retire();
    otherDoor.retire();
    retireContext(terminal);
    retireContext(otherTerminal);
  }
  expect(contextCallerOf(raw)).toBeUndefined();
});

test("Page loads stay live together until their exact 24-hour expiry", () => {
  const now = Date.now();
  const first = mintPageLoad(page, null, now);
  const raw = reveal(first);
  const second = mintPageLoad(page, null, now + 1);
  const expiry = now + 24 * 60 * 60 * 1000;
  expect(credentialRegistry.find(raw)).toBe(first);
  expect(pageLoadOf(first, expiry - 1)).toMatchObject({ page, issuedAt: now });
  expect(pageLoadOf(first, expiry)).toBeNull();
  expect(credentialRegistry.find(raw)).toBeUndefined();
  expect(pageLoadOf(second, expiry)).toMatchObject({ page, issuedAt: now + 1 });
});

test("Page load pressure evicts the oldest load and export redacts retired credentials", () => {
  const loads = Array.from({ length: 256 }, () => mintPageLoad(page, null));
  const oldest = loads[0]!;
  const next = loads[1]!;
  const raw = reveal(oldest);
  expect(pageLoadOf(oldest)).not.toBeNull(); // Access does not move insertion order.
  const newest = mintPageLoad(page, null);
  expect(credentialRegistry.find(raw)).toBeUndefined();
  expect(pageLoadOf(oldest)).toBeNull();
  expect(pageLoadOf(next)).not.toBeNull();
  expect(pageLoadOf(newest)).not.toBeNull();
  expect(diagnosticSecrets.current().has(raw)).toBe(true);
  expect(maskSerializedSecrets(JSON.stringify({ url: `/pages/tour/?pe-page-load=${raw}` }))).toBe(
    JSON.stringify({ url: "/pages/tour/?pe-page-load=[redacted]" }),
  );
  for (let i = 0; i < 256; i++) mintPageDoor(page).retire();
  expect(diagnosticSecrets.current().has(raw)).toBe(false);
});
