import { expect, test } from "vite-plus/test";
import { laneRoute, refusedLane } from "../src/engine/lanes.ts";
import { fixtureLanes } from "./fixtures/t3-engine/provider.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-one");

test("payer, route and key revision determine the provider instance", () => {
  const gateway = "https://gateway.test";
  const variants = [
    codex,
    personal,
    laneRoute("codex", { gateway, credential: "subscription" }),
    laneRoute("codex", { gateway, credential: "gateway-key" }),
    laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-two"),
  ];
  expect(new Set(variants.map(({ instanceId }) => instanceId)).size).toBe(variants.length);
  expect(variants.every(({ lane, instanceId }) => lane.id === instanceId)).toBe(true);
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
  expect(refusedLane(codex, failure)).toBeUndefined();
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
  const lane = name === "sign-in" || name === "engine missing" ? claude : personal;
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", what: failure.message, act });
});
