import { laneNeedAct } from "@pe/agent-contracts/pea-session";
import { expect, test } from "vite-plus/test";
import { creditRefusal, laneRoute, laneState, refusedLane } from "../src/engine/lanes.ts";
import {
  configuredPayer,
  makeEngineDiagnostics,
  safeKeyFingerprint,
} from "../src/engine/diagnostic.ts";
import { fixtureLanes } from "./fixtures/t3-engine/provider.ts";
import { Effect, FileSystem, Logger } from "effect";
import { NodeServices } from "@effect/platform-node";
import { stateTree } from "@pe/host-contracts/service-identity";
import { openKeyFingerprint } from "../src/engine/inference-secrets.ts";
import { join } from "node:path";
import { effectTest } from "./effect-test.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute("codex", { gateway: "", credential: "personal-key" }, "key-one");

test("payer records distinguish unknown credentials from assumed destinations", () => {
  expect(configuredPayer(personal)).toMatchObject({
    credentialSource: "unknown",
    keyFingerprint: "unknown",
    endpointHost: "unknown",
  });
  expect(configuredPayer(codex)).toMatchObject({
    endpointHost: "chatgpt.com",
    endpointEvidence: "engine-default",
  });
  expect(configuredPayer(claude)).toMatchObject({
    endpointHost: "api.anthropic.com",
    endpointEvidence: "engine-default",
  });
  expect(safeKeyFingerprint("sk-fake-malformed")).toBe("unknown");
});

effectTest("a malformed fingerprint seed regenerates while an unreadable one stays untouched", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const machine = stateTree(yield* fs.makeTempDirectoryScoped());
    const path = join(machine.state, "secrets", "inference.json");
    const first = yield* openKeyFingerprint(machine);
    expect(yield* first.isCurrent).toBe(true);
    yield* fs.writeFileString(path, "{invalid JSON");
    const replacement = yield* openKeyFingerprint(machine);
    expect(replacement.seedId).not.toBe(first.seedId);
    expect(yield* first.isCurrent).toBe(false);
    expect(yield* replacement.isCurrent).toBe(true);
    yield* fs.remove(path);
    yield* fs.makeDirectory(path);
    expect(yield* replacement.isCurrent).toBe(false);
    expect((yield* Effect.result(openKeyFingerprint(machine)))._tag).toBe("Failure");
    expect((yield* fs.stat(path)).type).toBe("Directory");
  }).pipe(Effect.provide(NodeServices.layer)),
);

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
] as const)("%s maps to a closed cause and action", (name, failure, act) => {
  const lane = name.startsWith("Claude")
    ? laneRoute("claude", { gateway: "", credential: "personal-key" }, "claude-key")
    : name === "sign-in" || name === "engine missing"
      ? claude
      : personal;
  const why = {
    "sign-in": "sign-in-refused",
    "engine missing": "not-installed",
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
