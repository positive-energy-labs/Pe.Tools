import { expect, test } from "vite-plus/test";
import { laneRoute, laneState, refusedLane } from "../src/engine/lanes.ts";
import { fixtureLanes } from "./fixtures/t3-engine/provider.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-one");

test("a completed Codex probe on a direct key does not need a signed-in account", () => {
  const lane = laneRoute("codex", { gateway: "", credential: "firm-key" }, "firm-key");
  const models = [{ slug: "o4-mini", name: "Mini" }];
  expect(
    laneState(
      lane,
      {
        instanceId: codex.instanceId,
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "unknown" },
        models,
      },
      undefined,
      undefined,
    ),
  ).toEqual({ is: "ready", models: [{ model: "o4-mini", label: "Mini" }] });
});

test("a completed Codex probe without a catalog needs another check", () => {
  const message = "Codex did not return its model catalog in time.";
  expect(
    laneState(
      codex,
      { instanceId: codex.instanceId, enabled: true, installed: true, message, models: [] },
      undefined,
      undefined,
    ),
  ).toEqual({ is: "needs", what: message, act: "check-again" });
});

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
    {
      class: "usage_limit",
      code: "responseTooManyFailedAttempts",
      message: "exceeded retry limit, last status: 429 Too Many Requests",
    },
  ],
  [
    "subscription usage limit",
    {
      class: "usage_limit",
      code: "usageLimitExceeded",
      message: "You've hit your usage limit.",
    },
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

// One request's 400 says nothing about the next request. The thread view supplies the
// credit reason when the Claude program stated one before T3's generic terminal error.
test("a Claude 400 without a stated reason leaves the lane available", () => {
  const lane = laneRoutes({ ...fixtureRoutes, claude: { credential: "firm-key", gateway: "" } })[
    "pea-claude"
  ];
  expect(
    refusedLane(lane, {
      class: "provider_error",
      code: "api_error_400",
      message: "Claude gave up after repeated API errors.",
      retryable: null,
    }),
  ).toBeUndefined();
});

test.each([
  ["sign-in", { code: "api_error_401", message: "Claude could not authenticate" }, "sign-in"],
  ["engine missing", { message: "spawn C:/Program Files/claude.exe ENOENT" }, "install"],
  ["refused key", { code: "invalid_api_key", message: "The API key was rejected" }, "add-key"],
  [
    "Claude credit refusal with its reason",
    { class: "provider_error", code: "api_error_400", message: "Credit balance is too low" },
    "check-again",
  ],
  [
    "Codex quota exhaustion",
    {
      class: "usage_limit",
      code: "usageLimitExceeded",
      message: "Quota exceeded. Check your plan and billing details.",
    },
    "check-again",
  ],
] as const)("%s keeps the provider's reason and offers a repair", (name, failure, act) => {
  const lane = name.startsWith("Claude")
    ? laneRoute("claude", { gateway: "", credential: "personal-key" }, "claude-key")
    : name === "sign-in" || name === "engine missing"
      ? claude
      : personal;
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", what: failure.message, act });
});
