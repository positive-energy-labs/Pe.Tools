import { expect, test } from "vite-plus/test";
import { laneRoute, laneState, refusedLane } from "../src/engine/lanes.ts";
import { makeEngineDiagnostics } from "../src/engine/diagnostic.ts";
import { fixtureLanes } from "./fixtures/t3-engine/provider.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-one");

test("provider sentences remove exact credentials and token shapes before bounding the text", () => {
  const secrets = ["redaction canary one", "redaction canary two"];
  const unlabelled = ["sk", "local", "z".repeat(24)].join("-");
  const bearer = ["fixture", "bearer", "marker"].join(".");
  const diagnostics = makeEngineDiagnostics(() => secrets);
  const report = {
    instanceId: personal.instanceId,
    enabled: true,
    installed: true,
    models: [],
    message: `Unavailable ${secrets.join(" ")}, ${unlabelled}, Bearer ${bearer}. ${"details ".repeat(100)}`,
  };
  const state = laneState(personal, report, undefined, undefined, diagnostics.sentence);
  expect(state.is).toBe("needs");
  if (state.is !== "needs") return;
  expect([unlabelled, bearer, ...secrets].some((value) => state.what.includes(value))).toBe(false);
  expect(state.what.length).toBe(300);
  expect(state.what.includes("[redacted]")).toBe(true);
  const refusal = refusedLane(
    personal,
    { code: "api_error_401", message: report.message },
    diagnostics.sentence,
  );
  expect(refusal?.what).toBe(`The engine could not authenticate with ${personal.lane.label}.`);
});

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
  const lane = laneRoute("claude", { credential: "firm-key", gateway: "" }, "firm-key");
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
] as const)("%s has a host-authored reason and a repair", (name, failure, act) => {
  const lane = name.startsWith("Claude")
    ? laneRoute("claude", { gateway: "", credential: "personal-key" }, "claude-key")
    : name === "sign-in" || name === "engine missing"
      ? claude
      : personal;
  const what =
    name === "engine missing"
      ? `${lane.lane.label} could not start.`
      : name === "Codex quota exhaustion"
        ? "Quota exceeded. Check your plan and billing details."
        : name === "Claude credit refusal with its reason"
          ? "Credit balance is too low. Check your plan and billing details."
          : `The engine could not authenticate with ${lane.lane.label}.`;
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", what, act });
});
