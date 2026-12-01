import { expect, test } from "vite-plus/test";
import { laneForInstance, laneRoutes, laneState, refusedLane } from "../src/engine/lanes.ts";
import { fixtureRoutes } from "./fixtures/t3-engine/provider.ts";

const lanes = laneRoutes(fixtureRoutes);

test("a completed Codex probe on a direct key does not need a signed-in account", () => {
  const lane = laneRoutes({
    ...fixtureRoutes,
    codex: { gateway: "", credential: "firm-key" },
  }).codex;
  const models = [{ slug: "o4-mini", name: "Mini" }];
  expect(
    laneState(
      lane,
      {
        instanceId: "codex",
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "unknown" },
        models,
      },
      undefined,
      undefined,
      undefined,
    ),
  ).toEqual({ is: "ready", models: [{ model: "o4-mini", label: "Mini" }] });
});

test("a completed Codex probe without a catalog needs another check", () => {
  const message = "Codex did not return its model catalog in time.";
  expect(
    laneState(
      lanes.codex,
      { instanceId: "codex", enabled: true, installed: true, message, models: [] },
      undefined,
      undefined,
      undefined,
    ),
  ).toEqual({ is: "needs", what: message, act: "check-again" });
});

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
  expect(refusedLane(lanes.codex, failure)).toBeUndefined();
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
    ? laneRoutes({ ...fixtureRoutes, claude: { credential: "personal-key", gateway: "" } })[
        "pea-claude"
      ]
    : name === "sign-in" || name === "engine missing"
      ? lanes["pea-claude"]
      : lanes.codex;
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", what: failure.message, act });
});
