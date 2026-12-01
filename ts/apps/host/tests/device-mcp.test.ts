import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { expect, test } from "vite-plus/test";
import { createDevices } from "../src/remote-device.ts";
import { admitCrossing, admitRequest, admitScript, live } from "../src/control.ts";
import { guardSave } from "../src/guards.ts";
import type { Caller } from "@pe/agent-contracts";

/*
 * ADR 0062, owner ruling 4: a paired MCP device names its target in each call, as Pea does, and
 * only the held acts of ADR 0038/0052 stay held. Mutant, run red once (2026-11-30): with
 * `external-mcp` restored to admitCrossing's refusal, the first expectation throws "read-only".
 */
test("a paired device writes the document it names, its saves stay held, and old grants never revive", async () => {
  const devices = createDevices();
  const device = devices.claim(devices.pair("mcp").code, "External app", "lan").session;
  const caller: Caller = {
    kind: "external-mcp",
    context: "external",
    label: device.label,
    device: device.id,
  };
  const lifetime = { key: fixtureDocumentKey("document"), fence: fixtureFence({ openId: "D" }) };
  expect(admitCrossing(caller, { kind: "document", ...lifetime }, "/actions")).toBeNull();
  // An MCP client no person paired carries no device: it reads, and every write is refused.
  const unpaired: Caller = { kind: "external-mcp", context: "external", label: "Unpaired" };
  expect(() => admitCrossing(unpaired, { kind: "document", ...lifetime }, "/actions")).toThrow(
    "pairs it",
  );
  expect(() => admitScript(unpaired, lifetime, "/actions", true)).toThrow("pairs it");
  // A ReadOnly run on a named document is a read; a write run's footprint is that document alone.
  expect(admitScript(caller, lifetime, "/actions", true)).toEqual([]);
  expect(admitScript(caller, lifetime, "/actions", false)).toEqual([
    { kind: "document", key: lifetime.key },
  ]);
  expect(() =>
    guardSave(caller, "central", { key: lifetime.key, title: "Chadds", isFamily: false }),
  ).toThrow();
  // A device reaches documents through operation routes; administration stays the person's.
  expect(() => admitRequest(caller, "operation", "/actions")).not.toThrow();
  expect(() => admitRequest(caller, "admin", "/pe/sharing")).toThrow();
  expect(
    (
      await live({
        kind: "grant",
        thread: "old-thread",
        headRevision: 4,
        lifetime,
        device: device.id,
      })
    )?.refusal.code,
  ).toBe("grant.revoked");
});
