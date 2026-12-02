import { laneNeedAct } from "@pe/agent-contracts/pea-session";
import { expect, test } from "vite-plus/test";
import { creditRefusal, laneRoute, laneState, refusedLane } from "../src/engine/lanes.ts";
import { makeEngineDiagnostics } from "../src/engine/diagnostic.ts";
import { fixtureLanes } from "./fixtures/t3-engine/provider.ts";
import { Effect, Logger } from "effect";
import { effectTest } from "./effect-test.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-one");

test("diagnostic logs redact a known credential in plain, JSON and URL form", () => {
  const marker = ["test canary", "+", '"quoted"'].join("");
  const fields = [marker, JSON.stringify(marker).slice(1, -1), encodeURIComponent(marker)];
  const diagnostics = makeEngineDiagnostics(() => [marker]);
  expect(fields.some((form) => diagnostics.redact(fields.join("\n")).includes(form))).toBe(false);
});

effectTest("structured engine diagnostics redact credentials and URL query values", () =>
  Effect.gen(function* () {
    const output: unknown[] = [];
    const diagnostics = makeEngineDiagnostics(() => ["sk-FAKE-observability-0000"]);
    yield* diagnostics
      .event("turn-failed", {
        setupId: codex.instanceId,
        diagnostic:
          'unexpected 401 sk-FAKE-observability-0000 {"gatewayToken":"opaque-canary"} https://example.test/v1?session=query-canary',
      })
      .pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => output.push(message))])));
    expect(JSON.stringify(output)).toContain("unexpected 401");
    expect(JSON.stringify(output)).toContain(codex.instanceId);
    expect(JSON.stringify(output)).not.toMatch(/FAKE|opaque-canary|query-canary/);
  }),
);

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
      { state: "installed" },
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
      { state: "installed" },
    ),
  ).toEqual({ is: "needs", why: "unavailable" });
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
  // Two gateways on one host read apart by their paths; a bare host keeps its plain name.
  const via = (gateway: string) =>
    laneRoute("codex", { gateway, credential: "gateway-key" }).lane.via;
  expect([
    via("https://gateway.example/team-a/"),
    via("https://gateway.example/team-b"),
    via(gateway),
  ]).toEqual([
    { kind: "gateway", name: "gateway.example/team-a" },
    { kind: "gateway", name: "gateway.example/team-b" },
    { kind: "gateway", name: "gateway.test" },
  ]);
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
  ["engine missing", { message: "spawn C:/Program Files/claude.exe ENOENT" }, "check-again"],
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
] as const)("%s maps to a closed cause and action", (name, failure, act) => {
  const lane = name.startsWith("Claude")
    ? laneRoute("claude", { gateway: "", credential: "personal-key" }, "claude-key")
    : name === "sign-in" || name === "engine missing"
      ? claude
      : personal;
  const why = {
    "sign-in": "sign-in-refused",
    "engine missing": "did-not-start",
    "refused key": "key-refused",
    "Claude credit refusal with its reason": "out-of-credit",
    "Codex quota exhaustion": "quota-exhausted",
  } as const;
  const cause = why[name];
  expect(refusedLane(lane, failure)).toEqual({ is: "needs", why: cause });
  expect(laneNeedAct(cause, lane.lane.pays)).toBe(act);
});

// The lane classifier, the transcript and the credit recovery all read this one pattern.
test.each(["Credit balance is too low", "API Error: 400 Credit balance is too low"])(
  "%s is read as a credit refusal",
  (text) => {
    expect(creditRefusal.test(text)).toBe(true);
  },
);

test("a reply that only mentions credit is not a credit refusal", () => {
  expect(creditRefusal.test("Your Credit balance is too low to matter here.")).toBe(false);
});

test("a guessed credit wording is left alone, so the transcript cannot swallow a reply", () => {
  expect(creditRefusal.test("Insufficient funds errors usually mean the card was declined.")).toBe(
    false,
  );
});
