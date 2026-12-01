import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { SessionView } from "../src/pea-session.ts";

test("a chat requires the identity from its stored engine selection", () => {
  const decode = Schema.decodeUnknownOption(SessionView.fields.model);
  expect(decode({ model: "example" })._tag).toBe("None");
  const lane = {
    kind: "retired",
    id: "old-gateway",
    engine: "codex",
    pays: "gateway-key",
    via: { kind: "gateway", name: "gateway.test" },
    label: "Codex via gateway.test",
  };
  expect(decode({ model: "example", lane })).toMatchObject({ _tag: "Some", value: { lane } });
  expect(
    decode({ model: "example", lane: { kind: "legacy", id: "pea-claude", engine: "claude" } })._tag,
  ).toBe("Some");
});
