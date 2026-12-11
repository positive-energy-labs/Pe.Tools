import { projectGatewayOrigin } from "../../src/agent/gateway.ts";
import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { Lane, SessionView } from "../../src/agent/pea-session.ts";

test("a blocked engine choice accepts a cause and rejects arbitrary diagnostic text", () => {
  const decode = Schema.decodeUnknownOption(Lane.fields.state, { onExcessProperty: "error" });
  expect(decode({ is: "needs", why: "unavailable" })._tag).toBe("Some");
  expect(decode({ is: "needs", why: "unknown text" })._tag).toBe("None");
  expect(decode({ is: "needs", why: "unavailable", what: "arbitrary engine text" })._tag).toBe(
    "None",
  );
});

test("a chat requires the identity from its stored engine selection", () => {
  const decode = Schema.decodeUnknownOption(SessionView.fields.model);
  expect(decode({ model: "example" })._tag).toBe("None");
  const lane = {
    kind: "retired",
    id: "old-gateway",
    engine: "codex",
    pays: "gateway-key",
    via: { kind: "gateway", name: projectGatewayOrigin("https://gateway.test") },
  };
  expect(decode({ model: "example", lane })).toMatchObject({ _tag: "Some", value: { lane } });
  // A chat stored while lanes carried a display label still opens; the label is dropped.
  const stored = decode({ model: "example", lane: { ...lane, label: "Codex via gateway.test" } });
  expect(stored).toMatchObject({ _tag: "Some", value: { lane } });
  expect(stored._tag === "Some" && "label" in stored.value.lane).toBe(false);
  expect(
    decode({ model: "example", lane: { kind: "legacy", id: "pea-claude", engine: "claude" } })._tag,
  ).toBe("Some");
});
