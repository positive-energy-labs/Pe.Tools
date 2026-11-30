import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { expect, test } from "vite-plus/test";
import { recordRead } from "../src/read-fences.ts";
import { createDevices } from "../src/remote-device.ts";
import { admitCrossing, live } from "../src/control.ts";
import type { Caller } from "@pe/agent-contracts";

test("paired MCP reads cannot confer write authority, and old grants never revive", async () => {
  const devices = createDevices();
  const device = devices.claim(devices.pair("mcp").code, "External app", "lan").session;
  const caller: Caller = {
    kind: "external-mcp",
    context: "external",
    label: device.label,
    device: device.id,
  };
  const lifetime = { key: fixtureDocumentKey("document"), fence: fixtureFence({ openId: "D" }) };
  recordRead(caller, lifetime);
  expect(() => admitCrossing(caller, { kind: "document", ...lifetime }, "/actions")).toThrow(
    "read-only",
  );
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
