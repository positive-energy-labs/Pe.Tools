import { agentSettingsSpecSchema } from "@pe/agent-contracts/agent-settings";
import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { settingsSpec } from "../src/engine/settings-spec.ts";

// One upstream T3 field per branch of the schema walker, not the whole list: a field rename upstream
// breaks this only when it removes an example below.
test("projects T3 settings schemas into typed, bounded fields", () => {
  const spec = settingsSpec();
  expect(() => Schema.decodeUnknownSync(agentSettingsSpecSchema)(spec)).not.toThrow();
  const general = (key: string) => spec.general.find(({ path }) => path.join(".") === key);
  const codex = (key: string) =>
    spec.drivers
      .find(({ driver }) => driver === "codex")
      ?.fields.find(({ path }) => path.join(".") === key);

  // A nullable number carries its isBetween bounds.
  expect(general("sidebarAutoSettleAfterDays")).toMatchObject({
    type: "number",
    nullable: true,
    minimum: 1,
    maximum: 90,
  });
  expect(general("responseStreamingMode")).toMatchObject({ type: "choice" });
  expect(general("responseStreamingMode")?.choices.length).toBeGreaterThan(1);
  expect(general("continueThreadsAfterServerUpdate")).toMatchObject({ type: "boolean" });
  expect(codex("binaryPath")).toMatchObject({ type: "string", driver: "codex" });
  expect(codex("enabled")).toMatchObject({ type: "boolean" });
  expect(codex("customModels")).toMatchObject({ type: "json" });
});
