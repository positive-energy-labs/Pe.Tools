import { readCredential } from "@pe/host-contracts/credential-read";
import { laneNeedAct } from "@pe/agent-contracts/pea-session";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { gatewayHostForAudit, type GatewayHost } from "@pe/agent-contracts/gateway";
import {
  creditRefusal,
  isKeyedSetup,
  laneRoute,
  laneState,
  randomPersonalRevision,
  refusedLane,
} from "../src/engine/lanes.ts";
import {
  catalogModelForAudit,
  makeEngineDiagnostics,
  type AuditedModel,
  safeKeyFingerprint,
} from "../src/engine/diagnostic.ts";
import { fixtureGatewayLane, fixtureLanes } from "./fixtures/t3-engine/provider.ts";
import { Effect, FileSystem, Logger } from "effect";
import { NodeServices } from "@effect/platform-node";
import { stateTree } from "@pe/host-contracts/service-identity";
import { inferenceDerivations, openKeyFingerprint } from "../src/engine/inference-secrets.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { effectTest } from "./effect-test.ts";

const [codex, claude] = fixtureLanes;
const personal = laneRoute(
  "codex",
  { gateway: "", credential: "personal-key" },
  randomPersonalRevision(),
);

const firmRoute = { gateway: "", credential: "firm-key" } as const;
const fixtureFirmRevision = inferenceDerivations(Buffer.alloc(32)).firmSetup(
  "codex",
  "/fixture",
  readCredential("fixture:lanes.test:0", () => "fixture-firm-api-key"),
);

effectTest("firm setup IDs defeat the old path and key guess without the seed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const machine = stateTree(yield* fs.makeTempDirectoryScoped());
    const other = stateTree(yield* fs.makeTempDirectoryScoped());
    const first = yield* openKeyFingerprint(machine);
    const reopened = yield* openKeyFingerprint(machine);
    const second = yield* openKeyFingerprint(other);
    const root = "/firm-fixture";
    const key = "fake-private-key";
    const rawHash = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const oldRevision = rawHash([root, key]);
    const guess = `pea-${rawHash(["codex", "firm-key", "", oldRevision]).slice(0, 60)}`;
    const id = (seed: typeof first, value: string) =>
      laneRoute(
        "codex",
        firmRoute,
        seed.firmSetup(
          "codex",
          root,
          readCredential("fixture:lanes.test:1", () => value),
        ),
      ).instanceId;
    expect(id(first, key)).not.toBe(guess);
    expect(isKeyedSetup(id(first, key))).toBe(true);
    expect(id(first, key).slice(5)).not.toBe(guess.slice(4, 63));
    expect(id(first, key)).toBe(id(reopened, key));
    expect(id(first, key)).not.toBe(id(second, key));
    expect(id(first, key)).not.toBe(id(first, "fake-private-rotated"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

effectTest("concurrent first opens agree on keyed gateway ids and the old URL guess fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const machine = stateTree(yield* fs.makeTempDirectoryScoped());
    const [left, right] = yield* Effect.all(
      [openKeyFingerprint(machine), openKeyFingerprint(machine)],
      { concurrency: 2 },
    );
    const route = {
      gateway: "https://fixture.test/opaque-fake-credential",
      credential: "gateway-key",
    } as const;
    const id = (seed: typeof left) =>
      laneRoute("codex", route, seed.gatewaySetup("codex", route.credential, route.gateway))
        .instanceId;
    const guess = createHash("sha256")
      .update(JSON.stringify(["codex", route.credential, route.gateway, undefined]))
      .digest("hex");
    expect(id(left)).toBe(id(right));
    expect(id(left).slice(5)).not.toBe(guess.slice(0, 59));
    expect(left.gatewayReference(route.gateway)).not.toBe(
      createHash("sha256").update(route.gateway).digest("hex").slice(0, 16),
    );
    expect(yield* left.isCurrent).toBe(true);
    expect(yield* right.isCurrent).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

effectTest("a one-character key cannot corrupt a typed send fingerprint or payer", () =>
  Effect.gen(function* () {
    const output: unknown[] = [];
    const fingerprint = safeKeyFingerprint("a000000000000000");
    expect(safeKeyFingerprint("sk-fake-malformed")).toBe("unknown");
    if (fingerprint === "unknown") throw Error("Invalid fixture fingerprint");
    const diagnostics = makeEngineDiagnostics(() => ["a", fingerprint]);
    yield* diagnostics
      .send({
        phase: "attempt",
        billingScope: "whole-turn",
        attemptId: "fixture",
        sessionId: "chat",
        messageId: "message",
        dispatchAt: 2,
        requested: {
          setupId: personal.instanceId,
          payer: "personal-key",
          engine: "codex",
          routeKind: "direct",
          model: catalogModelForAudit("mini", [{ model: "mini" }]),
        },
        savedSetup: {
          source: "saved-settings",
          observedAt: 1,
          credential: { source: "host-configured", kind: "OPENAI_API_KEY", fingerprint },
          destination: { source: "unknown" },
        },
      })
      .pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => output.push(message))])));
    expect(JSON.stringify(output)).toContain("a000000000000000");
    expect(JSON.stringify(output)).toContain("personal-key");
    expect(diagnostics.signInOutput("data")).toBe("data");
    expect(diagnostics.signInOutput("api_key=a")).toBe("[redacted]");
  }),
);

effectTest("send audit screens catalog models and decoded gateway hosts", () =>
  Effect.gen(function* () {
    const lines: string[] = [];
    expectTypeOf<string>().not.toExtend<AuditedModel>();
    expectTypeOf<string>().not.toExtend<GatewayHost>();
    expectTypeOf<string>().not.toExtend<
      Parameters<ReturnType<typeof makeEngineDiagnostics>["unavailable"]>[1]
    >();
    const marker = "gpt-sk-fake-catalog-fixture";
    const hostname = "sk-fake-hostname-fixture";
    const gateway = new URL(`https://%73${hostname.slice(1)}.test:8443/gateway-path-fixture`);
    const diagnostics = makeEngineDiagnostics(
      () => [marker],
      (line) => {
        lines.push(line);
      },
    );
    yield* diagnostics.send({
      phase: "attempt",
      billingScope: "whole-turn",
      attemptId: "attempt",
      dispatchAt: 1,
      sessionId: "session",
      messageId: "msg",
      requested: {
        setupId: fixtureGatewayLane("codex", gateway.href, "gateway-key").instanceId,
        payer: "gateway-key",
        engine: "codex",
        routeKind: "gateway",
        model: catalogModelForAudit(marker, [{ model: marker }, { model: "actual-model" }]),
      },
      savedSetup: {
        source: "saved-settings",
        observedAt: 0,
        credential: { source: "unknown" },
        destination: {
          source: "host-configured",
          kind: "gateway",
          host: gatewayHostForAudit(gateway),
          payer: "gateway-decides",
        },
      },
    });
    expect(lines.join("").includes(marker)).toBe(false);
    expect(lines.join("").includes(hostname)).toBe(false);
    expect(lines.join("").includes(gateway.pathname)).toBe(false);
    expect(JSON.parse(lines[0]!.slice(4))).toMatchObject({
      requested: { model: "other", engine: "codex", routeKind: "gateway" },
      savedSetup: { destination: { host: "other" } },
    });
    expect(catalogModelForAudit("actual-model", [{ model: "actual-model" }])).toBe("actual-model");
    expect(catalogModelForAudit("openai/gpt-mini:free", [{ model: "openai/gpt-mini:free" }])).toBe(
      "openai/gpt-mini:free",
    );
    const urlModel = "https://catalog.test/short-path-fixture";
    expect(catalogModelForAudit(urlModel, [{ model: urlModel }])).toBe("other");
    expect(catalogModelForAudit("opaque-fixture-without-a-catalog", [])).toBe("other");
    expect(gatewayHostForAudit(new URL("https://Fixture.test:8443/private"))).toBe("fixture.test");
  }),
);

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
  expect(fields.some((form) => diagnostics.signInOutput(fields.join("\n")).includes(form))).toBe(
    false,
  );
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
  const lane = laneRoute("codex", firmRoute, fixtureFirmRevision);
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
    fixtureGatewayLane("codex", gateway, "subscription"),
    fixtureGatewayLane("codex", gateway, "gateway-key"),
    laneRoute("codex", { gateway: "", credential: "personal-key" }, randomPersonalRevision()),
  ];
  expect(new Set(variants.map(({ instanceId }) => instanceId)).size).toBe(variants.length);
  expect(variants.every(({ lane, instanceId }) => lane.id === instanceId)).toBe(true);
  // Routes on one origin share a label while their setup IDs stay distinct.
  const via = (gateway: string) => fixtureGatewayLane("codex", gateway, "gateway-key").lane.via;
  expect([
    via("https://gateway.example/team-a/"),
    via("https://gateway.example/team-b"),
    via(gateway),
  ]).toEqual([
    { kind: "gateway", name: "https://gateway.example" },
    { kind: "gateway", name: "https://gateway.example" },
    { kind: "gateway", name: "https://gateway.test" },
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
  const lane = laneRoute("claude", firmRoute, fixtureFirmRevision);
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
    ? laneRoute("claude", { gateway: "", credential: "personal-key" }, randomPersonalRevision())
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
