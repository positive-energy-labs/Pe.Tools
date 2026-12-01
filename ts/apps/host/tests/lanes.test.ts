import { expect, test } from "vite-plus/test";
import { laneForInstance, laneRoutes, refusedLane } from "../src/engine/lanes.ts";
import { fixtureRoutes } from "./fixtures/t3-engine/provider.ts";

const lanes = laneRoutes(fixtureRoutes);

test("an instance has one applied lane and a route change replaces its ID", () => {
  expect(laneForInstance(lanes, "codex")).toBe(lanes.codex);
  expect(laneForInstance(lanes, "pea-claude")).toBe(lanes["pea-claude"]);
  expect(laneForInstance(lanes, "claudeAgent")).toBeUndefined();
  const after = laneRoutes({
    ...fixtureRoutes,
    codex: { gateway: "https://firm.test", credential: "firm-key" },
  });
  expect(Object.keys(after)).toEqual(Object.keys(lanes));
  expect(after.codex.lane.id).not.toBe(lanes.codex.lane.id);
  expect(after["pea-claude"].lane.id).toBe(lanes["pea-claude"].lane.id);
});

test.each([
  [
    "rate limit",
    { class: "usage_limit", code: "api_error_429", message: "Out of credits for this rate window" },
  ],
  ["overload", { code: "serverOverloaded", message: "Selected model is at capacity" }],
  ["cancel", { message: "Run cancelled" }],
  ["timeout", { message: "Timed out waiting for the model" }],
  ["tool ENOENT", { message: "Tool failed: spawn prettier ENOENT" }],
  ["policy 403", { code: "api_error_403", message: "Unauthorized model under workspace policy" }],
  ["unknown", { message: "The provider stopped processing the request" }],
])("%s leaves the lane available", (_label, failure) => {
  expect(refusedLane(lanes.codex, failure)).toBeUndefined();
});

test.each([
  ["sign-in", { code: "api_error_401", message: "Claude could not authenticate" }, "sign-in"],
  ["engine missing", { message: "spawn C:/Program Files/claude.exe ENOENT" }, "install"],
  ["refused key", { code: "invalid_api_key", message: "The API key was rejected" }, "add-key"],
  [
    "exhausted credit",
    { code: "api_error_402", message: "Credit balance is too low" },
    "check-again",
  ],
] as const)("%s keeps the provider's reason and offers a repair", (name, failure, act) => {
  const lane = name === "sign-in" || name === "engine missing" ? lanes["pea-claude"] : lanes.codex;
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", what: failure.message, act });
});
