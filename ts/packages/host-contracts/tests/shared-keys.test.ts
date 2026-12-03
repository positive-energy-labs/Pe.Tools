import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { keyRefusalText, resolveKey as resolve } from "../src/shared-keys.ts";
import { reveal } from "../src/credential-read.ts";

import { stateTree } from "../src/service-identity.ts";
const machine = stateTree(mkdtempSync(join(tmpdir(), "pe-keys-machine-")));
const resolveKey = (user: string | null, role: Parameters<typeof resolve>[1]) => {
  const key = resolve(user, role, machine);
  return "refused" in key ? key : { from: key.from, value: reveal(key.value) };
};

afterEach(() => vi.unstubAllEnvs());
const sharedWith = (text: string) => {
  const shared = mkdtempSync(join(tmpdir(), "pe-shared-keys-"));
  writeFileSync(join(shared, "keys.json"), text);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", shared);
};

test("the person's own key, then the firm keys.json by role, then a refusal, decoded as a flat map at the boundary", () => {
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", "");
  expect(resolveKey("", "openai.api-key")).toEqual({ refused: "no-shared-root" });
  expect(resolveKey(" fake-personal ", "openai.api-key")).toEqual({
    value: "fake-personal",
    from: "user",
  });
  sharedWith(JSON.stringify({ "openai.api-key": "phc_shared" }));
  expect(resolveKey(null, "openai.api-key")).toEqual({ value: "phc_shared", from: "shared" });
  expect(resolveKey("fake-personal", "openai.api-key")).toEqual({
    value: "fake-personal",
    from: "user",
  });
  expect(resolveKey(null, "anthropic.api-key")).toEqual({ refused: "no-shared-key" });
  expect(resolveKey(null, "toString" as never)).toEqual({ refused: "no-shared-key" });
});

test("rejects a one-character inference key from either source", () => {
  sharedWith(JSON.stringify({ "openai.api-key": "fake-shared", "anthropic.api-key": "a" }));
  expect(resolveKey("a", "openai.api-key")).toEqual({ refused: "key-too-short" });
  expect(resolveKey(null, "anthropic.api-key")).toEqual({ refused: "key-too-short" });
  expect(resolveKey(null, "openai.api-key")).toEqual({ value: "fake-shared", from: "shared" });
});

test("a malformed keys.json refuses without its bytes in the reason", () => {
  sharedWith(`{"openai.api-key": {"nested": "phc_leaky"}`);
  const key = resolveKey(null, "openai.api-key");
  expect(key).toEqual({ refused: "keys-unreadable" });
  expect(keyRefusalText("keys-unreadable", "openai.api-key")).not.toContain("phc_leaky");
});
