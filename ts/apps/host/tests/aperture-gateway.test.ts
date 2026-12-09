import { bindWork } from "@pe/agent-contracts";
import { apertureGatewaySchema } from "@pe/host-contracts/aperture";
import { readTier } from "@pe/host-internal/settings-files";
import { memoryLanding, RouteWorkspace } from "@pe/runtime";
import { withInvocationContext } from "@pe/runtime/context";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  apertureInstanceId,
  apertureStatus,
  bindT3ProviderInstances,
  laneModels,
  planAperture,
  readGatewayModels,
  reconcileAperture,
  refreshApertureOnStart,
  saveApertureGateway,
  watchApertureSettings,
} from "../src/aperture-gateway.ts";
import { hostPeDb } from "../src/host-ownership.ts";
import { writeHomesConfig } from "../src/content-roots.ts";
import { peDbSchema } from "@pe/host-internal/sqlite";
import { createPeRoutes } from "../src/pe-routes.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { writeSettingTier } from "../src/tiered-settings.ts";
import { human } from "./callers.ts";
import { fakeProviderInstances } from "./plugin-harness.ts";

const gateway = "https://aperture.example.ts.net";
// Rows shaped like the live gateway's `GET /v1/models` (2026-12-09), one per case.
const listing = {
  object: "list",
  data: [
    row("claude-sonnet-5-5", ["/v1/messages"], { requires_client_auth: false }),
    row("claude-opus-5-5", ["/v1/messages"], { requires_client_auth: false }),
    row("gpt-6.1-terra", ["/v1/responses", "/v1/chat/completions"], {
      requires_client_auth: false,
    }),
    // Listed twice upstream; provisioned once.
    row("gpt-6.1-terra", ["/v1/responses"], { requires_client_auth: false }),
    // Needs the client's own credential: the instance carries none.
    row("gpt-6.2-sol", ["/v1/responses"], { requires_client_auth: true }),
    // Locked, and a malformed lock: neither is provisioned.
    row("claude-locked", ["/v1/messages"], { requires_client_auth: false }, true),
    row("claude-odd-lock", ["/v1/messages"], { requires_client_auth: false }, "yes"),
    // Namespaced ids have no native driver family.
    row("anthropic/claude-sonnet-5.5", ["/v1/messages", "/v1/responses"], {
      requires_client_auth: false,
    }),
    { id: "" },
    "not a row",
  ],
};
function row(id: string, endpoints: string[], provider: object, locked?: unknown) {
  return {
    id,
    supported_endpoints: endpoints,
    metadata: { provider, ...(locked === undefined ? {} : { locked }) },
  };
}
const answering = (body: unknown, status = 200): typeof fetch => {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return Object.assign(impl, { calls });
};
const refusing: typeof fetch = async () => {
  throw new TypeError("fetch failed");
};

let unbind: (() => void) | undefined;
afterEach(() => unbind?.());

test("decodes the wire at the boundary and honors requires_client_auth and locked", async () => {
  const reading = await readGatewayModels(gateway, answering(listing));
  if (!reading.ok) throw new Error(reading.problem);
  expect(laneModels(reading.models, "messages")).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  expect(laneModels(reading.models, "responses")).toEqual(["gpt-6.1-terra"]);
  expect(await readGatewayModels(gateway, answering({ nope: 1 }))).toMatchObject({ ok: false });
  expect(await readGatewayModels(gateway, answering(listing, 502))).toMatchObject({ ok: false });
  expect(await readGatewayModels(gateway, refusing)).toMatchObject({ ok: false });
});

test("provisioning upserts by (origin, family), twice and across a restart, touching no other instance", async () => {
  const reading = await readGatewayModels(gateway, answering(listing));
  if (!reading.ok) throw new Error(reading.problem);
  const userInstances = {
    codex: { driver: "codex" },
    "claude-work": { driver: "claudeAgent", displayName: "Work", config: { homePath: "~/w" } },
  };
  const t3 = fakeProviderInstances(userInstances);
  const first = planAperture(gateway, reading.models, await t3.read());
  expect(first.map((m) => m.operation)).toEqual(["upsert", "upsert"]);
  const once = await t3.apply(first);
  expect(planAperture(gateway, reading.models, once)).toEqual([]);
  // A restart re-derives from T3's stored state alone: nothing to do, nothing duplicated.
  const restarted = fakeProviderInstances(structuredClone(once));
  expect(planAperture(gateway, reading.models, await restarted.read())).toEqual([]);
  expect(Object.keys(once).toSorted()).toEqual(
    [
      ...Object.keys(userInstances),
      apertureInstanceId(gateway, "messages"),
      apertureInstanceId(gateway, "responses"),
    ].toSorted(),
  );
  for (const [id, instance] of Object.entries(userInstances)) expect(once[id]).toEqual(instance);

  const claude = once[apertureInstanceId(gateway, "messages")] as Record<string, any>;
  expect(claude.environment).toEqual([
    { name: "ANTHROPIC_BASE_URL", value: gateway, sensitive: false },
  ]);
  // P9: no custom home, so the person's own Claude settings and MCP servers still load.
  expect(claude.config.homePath).toBeUndefined();
  expect(claude.config.launchArgs).toContain(
    `"aperture":{"type":"http","url":"${gateway}/v1/mcp"}`,
  );
  const codex = once[apertureInstanceId(gateway, "responses")] as Record<string, any>;
  expect(codex.config).toMatchObject({ customModels: ["gpt-6.1-terra"] });
  expect(codex.config.homePath).toBeUndefined();
  expect(codex.config.launchArgs).toContain(`-c 'mcp_servers.aperture.url="${gateway}/v1/mcp"'`);

  // A person who turned a lane off keeps it off.
  once[apertureInstanceId(gateway, "messages")] = { ...claude, enabled: false };
  expect(planAperture(gateway, reading.models, once)).toEqual([]);
  // A new gateway replaces Pe's lanes and still names no instance Pe does not own.
  const moved = planAperture("https://other.example", reading.models, once);
  expect(moved.filter((m) => m.operation === "remove").map((m) => m.instanceId)).toEqual(
    [apertureInstanceId(gateway, "messages"), apertureInstanceId(gateway, "responses")].toSorted(),
  );
  expect(moved.some((m) => m.instanceId in userInstances)).toBe(false);
});

test("a failed probe changes nothing: no T3 write, no saved gateway", async () => {
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const before = { instances: await t3.read(), file: readTier("user", "aperture", null).sha256 };
  expect(await saveApertureGateway({ gateway }, refusing)).toMatchObject({
    refused: true,
    status: 502,
  });
  expect(await saveApertureGateway({ gateway: `${gateway}/v1` }, answering(listing))).toMatchObject(
    { refused: true, status: 400 },
  );
  expect(await t3.read()).toEqual(before.instances);
  expect(readTier("user", "aperture", null).sha256).toBe(before.file);
});

test("saving keeps the URL at the user tier, provisions T3 and reads back current lanes", async () => {
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const saved = await saveApertureGateway({ gateway: `${gateway}/` }, answering(listing));
  expect(saved).toMatchObject({
    gateway,
    from: "user",
    t3: true,
    reading: { state: "reachable", withheld: 4 },
  });
  if ("refused" in saved) throw new Error(saved.message);
  expect(saved.lanes.map((lane) => [lane.family, lane.state])).toEqual([
    ["messages", "current"],
    ["responses", "current"],
  ]);
  expect(readTier("user", "aperture", null).json).toMatchObject({ gateway });
  const again = await saveApertureGateway({ gateway }, answering(listing));
  expect(again).toEqual(saved);
  expect(await apertureStatus(refusing)).toMatchObject({
    reading: { state: "unreachable" },
    lanes: [{ state: "unchecked" }, { state: "unchecked" }],
  });
});

test("outside T3 the lane refuses instead of writing", async () => {
  expect(await saveApertureGateway({ gateway }, answering(listing))).toMatchObject({
    refused: true,
    status: 503,
  });
  expect(await apertureStatus(answering(listing))).toMatchObject({ t3: false });
});

test("T3 settings not loaded yet answer 503 and write nothing", async () => {
  const t3 = fakeProviderInstances();
  const beforeSha = readTier("user", "aperture", null).sha256;
  const freshGateway = "https://brand-new.example.ts.net";
  unbind = bindT3ProviderInstances({
    read: () => Promise.reject(new Error("T3 settings are not ready yet.")),
    apply: t3.apply,
  });
  expect(await apertureStatus(answering(listing))).toMatchObject({ refused: true, status: 503 });
  expect(await saveApertureGateway({ gateway: freshGateway }, answering(listing))).toMatchObject({
    refused: true,
    status: 503,
  });
  expect(await t3.read()).toEqual({});
  expect(readTier("user", "aperture", null).sha256).toBe(beforeSha);

  // An apply failure must also leave Settings/aperture.json untouched.
  unbind();
  unbind = bindT3ProviderInstances({
    read: () => t3.read(),
    apply: () => Promise.reject(new Error("T3 apply failed")),
  });
  expect(await saveApertureGateway({ gateway: freshGateway }, answering(listing))).toMatchObject({
    refused: true,
    status: 503,
  });
  expect(readTier("user", "aperture", null).sha256).toBe(beforeSha);
});

test("start-up refresh never removes owned lanes when the gateway answers an empty model list", async () => {
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  const applied: unknown[][] = [];
  unbind = bindT3ProviderInstances({
    read: () => t3.read(),
    apply: (mutations) => {
      applied.push([...mutations]);
      return t3.apply(mutations);
    },
  });
  const saved = await saveApertureGateway({ gateway }, answering(listing));
  if ("refused" in saved) throw new Error(saved.message);
  const before = await t3.read();
  applied.length = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering({ object: "list", data: [] });
  try {
    await refreshApertureOnStart(() => {});
  } finally {
    globalThis.fetch = originalFetch;
  }

  expect(
    applied.flat().filter((m) => (m as { operation?: string }).operation === "remove"),
  ).toEqual([]);
  expect(await t3.read()).toEqual(before);
});

test("gateway schema restricts host characters, arg builder encodes safely, and model ids disallow control chars and unbounded length", async () => {
  for (const bad of [
    "http://a'b.example",
    'http://a"b.example',
    "http://a;b.example",
    "http://a`b.example",
    "http://a,b.example",
    "http://a=b.example",
  ]) {
    expect(apertureGatewaySchema.safeParse(bad).success, `expected refusal for ${bad}`).toBe(false);
  }
  for (const good of [
    "https://aperture.example.ts.net",
    "http://127.0.0.1:8080",
    "http://[::1]:8080",
  ]) {
    expect(apertureGatewaySchema.safeParse(good).success, `expected acceptance for ${good}`).toBe(
      true,
    );
  }

  // Defense-in-depth: even if an unvalidated string reaches planAperture, JSON/TOML/CLI encoding escapes quotes.
  const hostile = "http://a'b\"c.example";
  const mutations = planAperture(
    hostile,
    [
      { id: "claude-sonnet-5-5", requiresClientAuth: false, endpoints: ["/v1/messages"] },
      { id: "gpt-6.1-terra", requiresClientAuth: false, endpoints: ["/v1/responses"] },
    ],
    {},
  );
  const [claudeMutation, codexMutation] = mutations;
  if (!claudeMutation || !("instance" in claudeMutation)) throw new Error("expected claude upsert");
  if (!codexMutation || !("instance" in codexMutation)) throw new Error("expected codex upsert");
  const claudeArgs = (claudeMutation.instance as { config: { launchArgs: string } }).config
    .launchArgs;
  const codexArgs = (codexMutation.instance as { config: { launchArgs: string } }).config
    .launchArgs;
  expect(claudeArgs).toContain("'\\''");
  expect(claudeArgs).toContain('\\"');
  expect(codexArgs).toContain("'\\''");
  expect(codexArgs).toContain('\\"');

  // P28(c): control chars and unbounded model ids are dropped at decode.
  const reading = await readGatewayModels(
    gateway,
    answering({
      object: "list",
      data: [
        row("claude-sonnet-5-5", ["/v1/messages"], { requires_client_auth: false }),
        row("claude-evil\nline", ["/v1/messages"], { requires_client_auth: false }),
        row(`claude-${"x".repeat(200)}`, ["/v1/messages"], { requires_client_auth: false }),
      ],
    }),
  );
  if (!reading.ok) throw new Error(reading.problem);
  expect(laneModels(reading.models, "messages")).toEqual(["claude-sonnet-5-5"]);
});

test("start-up refresh re-reads the saved gateway across retries and does not undo a newer save", async () => {
  const oldGateway = "https://old.example.ts.net";
  const newGateway = "https://new.example.ts.net";
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  let ready = true;
  let firstReadRejected!: () => void;
  const sawFirstReadFailure = new Promise<void>((resolve) => {
    firstReadRejected = resolve;
  });
  unbind = bindT3ProviderInstances({
    read: () => {
      if (!ready) {
        ready = true;
        firstReadRejected();
        return Promise.reject(new Error("T3 settings are not ready yet."));
      }
      return t3.read();
    },
    apply: (mutations) => t3.apply(mutations),
  });

  // Start with oldGateway saved, then simulate T3 booting (first read fails).
  const initial = await saveApertureGateway({ gateway: oldGateway }, answering(listing));
  if ("refused" in initial) throw new Error(initial.message);
  ready = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  try {
    const refreshPromise = refreshApertureOnStart(() => {});
    await sawFirstReadFailure;
    // While refresh waits to retry, the user saves newGateway.
    const savedNew = await saveApertureGateway({ gateway: newGateway }, answering(listing));
    if ("refused" in savedNew) throw new Error(savedNew.message);
    await refreshPromise;
  } finally {
    globalThis.fetch = originalFetch;
  }

  expect(readTier("user", "aperture", null).json).toMatchObject({ gateway: newGateway });
  const finalInstances = await t3.read();
  expect(Object.keys(finalInstances)).toContain(apertureInstanceId(newGateway, "messages"));
  expect(Object.keys(finalInstances)).toContain(apertureInstanceId(newGateway, "responses"));
  expect(Object.keys(finalInstances)).not.toContain(apertureInstanceId(oldGateway, "messages"));
  expect(Object.keys(finalInstances)).not.toContain(apertureInstanceId(oldGateway, "responses"));
});

test("start-up refresh skips stale cached models when gateway B is saved during a two-rejection boot retry window", async () => {
  const gatewayA = "https://boot-a.example.ts.net";
  const gatewayB = "https://boot-b.example.ts.net";
  const listingA = {
    object: "list",
    data: [row("claude-boot-a", ["/v1/messages"], { requires_client_auth: false })],
  };
  const listingB = {
    object: "list",
    data: [row("claude-boot-b", ["/v1/messages"], { requires_client_auth: false })],
  };
  const byGateway: typeof fetch = async (input) => {
    const url = String(input);
    const body = url.startsWith(gatewayB) ? listingB : listingA;
    return new Response(JSON.stringify(body), { status: 200 });
  };

  // Seed gateway A on disk, then simulate a fresh T3 boot with no Aperture lanes yet.
  const seedT3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(seedT3);
  const seeded = await saveApertureGateway({ gateway: gatewayA }, byGateway);
  if ("refused" in seeded) throw new Error(seeded.message);
  unbind();

  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  const applied: Array<{ operation?: string; instanceId?: string }> = [];
  let readCalls = 0;
  let markSecondRejection!: () => void;
  const sawSecondRejection = new Promise<void>((resolve) => {
    markSecondRejection = resolve;
  });
  let markSaveInLock!: () => void;
  const saveInLock = new Promise<void>((resolve) => {
    markSaveInLock = resolve;
  });
  let releaseSave!: () => void;
  const holdSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });

  unbind = bindT3ProviderInstances({
    read: async () => {
      readCalls += 1;
      if (readCalls <= 2) {
        if (readCalls === 2) markSecondRejection();
        throw new Error("T3 settings are not ready yet.");
      }
      if (readCalls === 3) {
        markSaveInLock();
        await holdSave;
      }
      return t3.read();
    },
    apply: (mutations) => {
      applied.push(...(mutations as Array<{ operation?: string; instanceId?: string }>));
      return t3.apply(mutations);
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = byGateway;
  try {
    const refreshPromise = refreshApertureOnStart(() => {});
    await sawSecondRejection;
    // Gateway B save starts during the retry window and holds the lock across retry #2's wake-up
    // so boot enters the lock with gateway A's cached reading while disk now holds gateway B.
    const savePromise = saveApertureGateway({ gateway: gatewayB }, byGateway);
    await saveInLock;
    await new Promise((resolve) => setTimeout(resolve, 1150));
    releaseSave();
    const savedB = await savePromise;
    if ("refused" in savedB) throw new Error(savedB.message);
    await refreshPromise;
  } finally {
    globalThis.fetch = originalFetch;
  }

  expect(applied.some((m) => m.instanceId === apertureInstanceId(gatewayA, "messages"))).toBe(
    false,
  );
  expect(applied.some((m) => m.instanceId === apertureInstanceId(gatewayA, "responses"))).toBe(
    false,
  );
  expect(readTier("user", "aperture", null).json).toMatchObject({ gateway: gatewayB });
  const finalInstances = await t3.read();
  expect(Object.keys(finalInstances)).not.toContain(apertureInstanceId(gatewayA, "messages"));
  expect(finalInstances[apertureInstanceId(gatewayB, "messages")]).toMatchObject({
    config: { customModels: ["claude-boot-b"] },
  });
});

test("a 302 redirect to another origin is refused 502 with no write and only one request", async () => {
  const redirectGateway = "https://redirect-check.example.ts.net";
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const before = { instances: await t3.read(), file: readTier("user", "aperture", null).sha256 };
  const calls: string[] = [];
  const redirecting: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === `${redirectGateway}/v1/models`) {
      if (init?.redirect !== "manual") {
        return redirecting("https://other-origin.example/v1/models", init);
      }
      return new Response(null, {
        status: 302,
        headers: { location: "https://other-origin.example/v1/models" },
      });
    }
    return new Response(JSON.stringify(listing), { status: 200 });
  };
  expect(await saveApertureGateway({ gateway: redirectGateway }, redirecting)).toMatchObject({
    refused: true,
    status: 502,
  });
  expect(calls).toEqual([`${redirectGateway}/v1/models`]);
  expect(await t3.read()).toEqual(before.instances);
  expect(readTier("user", "aperture", null).sha256).toBe(before.file);
});

test("readGatewayModels streams the body and cancels once it exceeds 1 MB", async () => {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(256 * 1024).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled <= 20) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamingFetch: typeof fetch = async () => new Response(stream, { status: 200 });
  const reading = await readGatewayModels(gateway, streamingFetch);
  expect(reading).toEqual({ ok: false, problem: "The model list is too large." });
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThan(10);
});

test("PUT /pe/aperture answers 400 on malformed JSON instead of throwing", async () => {
  const routes = createPeRoutes({ registrations: [], workspace: {} as never });
  const response = await routes.fetch(
    new Request("http://127.0.0.1/pe/aperture", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    }),
  );
  expect(response.status).toBe(400);
});

test("clearing the gateway removes all owned Aperture lanes and leaves other instances intact", async () => {
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const saved = await saveApertureGateway({ gateway }, answering(listing));
  if ("refused" in saved) throw new Error(saved.message);
  expect(Object.keys(await t3.read())).toContain(apertureInstanceId(gateway, "messages"));

  const cleared = await saveApertureGateway({ gateway: null });
  expect(cleared).toEqual({
    gateway: null,
    from: "user",
    firmGateway: null,
    t3: true,
    reading: { state: "off" },
    lanes: [],
  });
  expect(await t3.read()).toEqual({ codex: { driver: "codex" } });
  expect((readTier("user", "aperture", null).json as Record<string, unknown> | null)?.gateway).toBe(
    false,
  );
});

test("clearing with a firm default stores an explicit user off that survives restart until saved again", async () => {
  const firmGateway = "https://firm-aperture.example.ts.net";
  const drive = mkdtempSync(join(tmpdir(), "pe-aperture-firm-"));
  const firm = join(drive, "04 PE Software Files", "Pe.Tools");
  mkdirSync(join(firm, "Settings"), { recursive: true });
  writeFileSync(
    join(firm, "Settings", "aperture.json"),
    `${JSON.stringify({ gateway: firmGateway }, null, 2)}\n`,
  );
  const userPath = readTier("user", "aperture", null).path;
  if (userPath) rmSync(userPath, { force: true });

  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  try {
    // Boot provisions from the firm default when the user has made no choice yet.
    const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
    unbind = bindT3ProviderInstances(t3);
    await refreshApertureOnStart(() => {});
    expect(Object.keys(await t3.read())).toContain(apertureInstanceId(firmGateway, "messages"));
    expect(Object.keys(await t3.read())).toContain(apertureInstanceId(firmGateway, "responses"));

    // Explicit clear removes the lanes, records user-tier off, and still reports the firm default.
    const cleared = await saveApertureGateway({ gateway: null });
    expect(cleared).toEqual({
      gateway: null,
      from: "user",
      firmGateway,
      t3: true,
      reading: { state: "off" },
      lanes: [],
    });
    expect(await t3.read()).toEqual({ codex: { driver: "codex" } });
    expect(
      (readTier("user", "aperture", null).json as Record<string, unknown> | null)?.gateway,
    ).toBe(false);

    // Simulated restart: boot refresh must honor the user's explicit off over the firm default.
    unbind();
    const restarted = fakeProviderInstances({ codex: { driver: "codex" } });
    unbind = bindT3ProviderInstances(restarted);
    await refreshApertureOnStart(() => {});
    expect(await restarted.read()).toEqual({ codex: { driver: "codex" } });
    expect(await apertureStatus(answering(listing))).toEqual({
      gateway: null,
      from: "user",
      firmGateway,
      t3: true,
      reading: { state: "off" },
      lanes: [],
    });

    // Saving a URL again (even the firm default) turns the lanes back on.
    const restored = await saveApertureGateway({ gateway: firmGateway }, answering(listing));
    expect(restored).toMatchObject({
      gateway: firmGateway,
      from: "user",
      firmGateway,
      t3: true,
      reading: { state: "reachable" },
    });
    if ("refused" in restored) throw new Error(restored.message);
    expect(restored.lanes.map((lane) => [lane.family, lane.state])).toEqual([
      ["messages", "current"],
      ["responses", "current"],
    ]);
    expect(Object.keys(await restarted.read())).toContain(
      apertureInstanceId(firmGateway, "messages"),
    );
    expect(Object.keys(await restarted.read())).toContain(
      apertureInstanceId(firmGateway, "responses"),
    );
  } finally {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
    rmSync(drive, { recursive: true, force: true });
  }
});

function settingsTimelineHarness() {
  const workspace = new RouteWorkspace({
    registrations: [],
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
  });
  const noReceipts = async () => [];
  const timeline = hostTimeline(workspace, noReceipts);
  const routes = createPeRoutes({
    workspace,
    registrations: [],
    timelineReceipts: noReceipts,
  });
  const works = [bindWork("settings", null)];
  return {
    read: () => timeline.read(works, "human"),
    async undo(expected: unknown) {
      const response = await withInvocationContext({ caller: human }, () =>
        routes.fetch(
          new Request("http://127.0.0.1/pe/route-state/settings/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ direction: "undo", works, expected }),
          }),
        ),
      );
      return response.json() as Promise<Record<string, unknown>>;
    },
  };
}

test("P46: generic Settings Undo after Save -> Clear re-provisions live T3 Aperture instances", async () => {
  const userInstances = {
    codex: { driver: "codex" },
    "claude-work": { driver: "claudeAgent", displayName: "Work" },
  };
  const t3 = fakeProviderInstances(userInstances);
  unbind = bindT3ProviderInstances(t3);
  const userPath = readTier("user", "aperture", null).path;
  if (userPath) rmSync(userPath, { force: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  try {
    const h = settingsTimelineHarness();

    // 1. Save provisions both Aperture lanes.
    const saved = await saveApertureGateway({ gateway }, answering(listing));
    if ("refused" in saved) throw new Error(saved.message);
    const saveSha = readTier("user", "aperture", null).sha256;
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "claude-work",
        "codex",
        apertureInstanceId(gateway, "messages"),
        apertureInstanceId(gateway, "responses"),
      ].toSorted(),
    );

    // 2. Clear removes Aperture lanes while preserving user providers.
    const cleared = await saveApertureGateway({ gateway: null });
    if ("refused" in cleared) throw new Error(cleared.message);
    expect(await t3.read()).toEqual(userInstances);

    // 3. Ordinary Settings Timeline offers Undo for the Clear write.
    const beforeUndo = await h.read();
    expect(beforeUndo.undo).toMatchObject({
      home: userPath,
      label: expect.stringContaining("aperture gateway at user"),
    });

    // 4. Generic Settings Undo restores the gateway file bytes AND re-provisions T3 instances.
    const undone = await h.undo(beforeUndo.undo);
    expect(undone).toMatchObject({ ok: true });
    expect(readTier("user", "aperture", null).sha256).toBe(saveSha);
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "claude-work",
        "codex",
        apertureInstanceId(gateway, "messages"),
        apertureInstanceId(gateway, "responses"),
      ].toSorted(),
    );
    expect(await t3.read()).toMatchObject(userInstances);
    const statusAfterUndo = await apertureStatus(answering(listing));
    if ("refused" in statusAfterUndo) throw new Error(statusAfterUndo.message);
    expect(statusAfterUndo.lanes.map((lane) => [lane.family, lane.state])).toEqual([
      ["messages", "current"],
      ["responses", "current"],
    ]);

    // 5. Clear after Undo removes the Aperture instances again.
    const clearedAgain = await saveApertureGateway({ gateway: null });
    if ("refused" in clearedAgain) throw new Error(clearedAgain.message);
    expect(await t3.read()).toEqual(userInstances);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic Settings Undo converges across gateway switch and Save -> Clear -> Save -> Undo -> Undo", async () => {
  const gatewayA = "https://undo-a.example.ts.net";
  const gatewayB = "https://undo-b.example.ts.net";
  const userInstances = { codex: { driver: "codex" } };
  const t3 = fakeProviderInstances(userInstances);
  unbind = bindT3ProviderInstances(t3);
  const userPath = readTier("user", "aperture", null).path;
  if (userPath) rmSync(userPath, { force: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  try {
    const h = settingsTimelineHarness();

    // Save A -> Save B -> Undo switches live T3 lanes from B back to A.
    expect(await saveApertureGateway({ gateway: gatewayA }, answering(listing))).not.toHaveProperty(
      "refused",
    );
    expect(await saveApertureGateway({ gateway: gatewayB }, answering(listing))).not.toHaveProperty(
      "refused",
    );
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "codex",
        apertureInstanceId(gatewayB, "messages"),
        apertureInstanceId(gatewayB, "responses"),
      ].toSorted(),
    );

    const undoB = await h.read();
    expect(await h.undo(undoB.undo)).toMatchObject({ ok: true });
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "codex",
        apertureInstanceId(gatewayA, "messages"),
        apertureInstanceId(gatewayA, "responses"),
      ].toSorted(),
    );

    // Clear -> Save B -> Undo removes B (restoring off) -> Undo restores A!
    expect(await saveApertureGateway({ gateway: null })).not.toHaveProperty("refused");
    expect(await t3.read()).toEqual(userInstances);
    expect(await saveApertureGateway({ gateway: gatewayB }, answering(listing))).not.toHaveProperty(
      "refused",
    );
    expect(Object.keys(await t3.read())).toContain(apertureInstanceId(gatewayB, "messages"));

    const undoToOff = await h.read();
    expect(await h.undo(undoToOff.undo)).toMatchObject({ ok: true });
    expect(
      (readTier("user", "aperture", null).json as Record<string, unknown> | null)?.gateway,
    ).toBe(false);
    expect(await t3.read()).toEqual(userInstances);

    const undoToA = await h.read();
    expect(await h.undo(undoToA.undo)).toMatchObject({ ok: true });
    expect(
      (readTier("user", "aperture", null).json as Record<string, unknown> | null)?.gateway,
    ).toBe(gatewayA);
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "codex",
        apertureInstanceId(gatewayA, "messages"),
        apertureInstanceId(gatewayA, "responses"),
      ].toSorted(),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic Settings Undo refuses atomically without desync when gateway is unreachable, then succeeds once reachable", async () => {
  const userInstances = { codex: { driver: "codex" } };
  const t3 = fakeProviderInstances(userInstances);
  unbind = bindT3ProviderInstances(t3);
  const userPath = readTier("user", "aperture", null).path;
  if (userPath) rmSync(userPath, { force: true });

  const originalFetch = globalThis.fetch;
  try {
    const h = settingsTimelineHarness();
    expect(await saveApertureGateway({ gateway }, answering(listing))).not.toHaveProperty(
      "refused",
    );
    const saveSha = readTier("user", "aperture", null).sha256;
    expect(await saveApertureGateway({ gateway: null })).not.toHaveProperty("refused");
    const clearSha = readTier("user", "aperture", null).sha256;
    expect(await t3.read()).toEqual(userInstances);

    // Gateway goes down: Undo must refuse without restoring file bytes or consuming the ledger row.
    globalThis.fetch = refusing;
    const before = await h.read();
    expect(await h.undo(before.undo)).toMatchObject({
      ok: false,
      kind: "refused",
    });
    expect(readTier("user", "aperture", null).sha256).toBe(clearSha);
    expect(await t3.read()).toEqual(userInstances);

    // Once the gateway answers again, the same Undo succeeds and converges both file and T3.
    globalThis.fetch = answering(listing);
    const retry = await h.read();
    expect(retry.undo).toEqual(before.undo);
    expect(await h.undo(retry.undo)).toMatchObject({ ok: true });
    expect(readTier("user", "aperture", null).sha256).toBe(saveSha);
    expect(Object.keys(await t3.read()).toSorted()).toEqual(
      [
        "codex",
        apertureInstanceId(gateway, "messages"),
        apertureInstanceId(gateway, "responses"),
      ].toSorted(),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reconcileAperture is idempotent and external edits to Settings/aperture.json converge T3", async () => {
  const externalGateway = "https://external-edit.example.ts.net";
  const userInstances = { codex: { driver: "codex" } };
  const t3 = fakeProviderInstances(userInstances);
  let applyCalls = 0;
  unbind = bindT3ProviderInstances({
    read: () => t3.read(),
    apply: (mutations) => {
      applyCalls += 1;
      return t3.apply(mutations);
    },
  });
  const userPath = readTier("user", "aperture", null).path;
  if (!userPath) throw new Error("expected user aperture settings path");
  rmSync(userPath, { force: true });
  mkdirSync(dirname(userPath), { recursive: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  const stopWatch = watchApertureSettings();
  try {
    // External write of a gateway URL converges T3 to that gateway's lanes.
    writeFileSync(userPath, `${JSON.stringify({ gateway: externalGateway }, null, 2)}\n`);
    await expect
      .poll(async () => Object.keys(await t3.read()).toSorted())
      .toEqual(
        [
          "codex",
          apertureInstanceId(externalGateway, "messages"),
          apertureInstanceId(externalGateway, "responses"),
        ].toSorted(),
      );

    // Explicit reconcile again is a no-op (strictly idempotent: zero apply calls).
    const beforeIdempotent = applyCalls;
    const second = await reconcileAperture({ fetchImpl: answering(listing) });
    expect(second).not.toHaveProperty("refused");
    expect(applyCalls).toBe(beforeIdempotent);

    // External write of `gateway: false` removes owned lanes while preserving user providers.
    writeFileSync(userPath, `${JSON.stringify({ gateway: false }, null, 2)}\n`);
    await expect.poll(() => t3.read()).toEqual(userInstances);
  } finally {
    stopWatch();
    globalThis.fetch = originalFetch;
  }
});

test("P46 hold #1: refused Undo compensates T3 when a concurrent file edit wins CAS during apply", async () => {
  const userInstances = { codex: { driver: "codex" } };
  const t3 = fakeProviderInstances(userInstances);
  let interrupt = false;
  unbind = bindT3ProviderInstances({
    read: t3.read,
    apply: async (mutations) => {
      const result = await t3.apply(mutations);
      if (interrupt) {
        interrupt = false;
        writeFileSync(
          readTier("user", "aperture", null).path!,
          JSON.stringify({ gateway: false, note: "external edit during T3 apply" }),
        );
      }
      return result;
    },
  });
  const path = readTier("user", "aperture", null).path!;
  rmSync(path, { force: true });
  expect(await saveApertureGateway({ gateway }, answering(listing))).not.toHaveProperty("refused");
  expect(await saveApertureGateway({ gateway: null })).not.toHaveProperty("refused");
  const h = settingsTimelineHarness();
  const before = await h.read();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  interrupt = true;
  try {
    const lastRow = () =>
      hostPeDb()
        .db.select()
        .from(peDbSchema.homeWrite)
        .orderBy(peDbSchema.homeWrite.seq)
        .all()
        .at(-1);
    expect(lastRow()!.undoneAt).toBeNull();
    const result = await h.undo(before.undo);
    expect(result).toMatchObject({ ok: false, kind: "refused" });
    expect(lastRow()!.undoneAt).toBeNull();
    expect(readTier("user", "aperture", null).json).toEqual({
      gateway: false,
      note: "external edit during T3 apply",
    });
    // All-or-nothing: T3 must be compensated back so no Aperture lanes remain after the refused Undo.
    expect(await t3.read()).toEqual(userInstances);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("P46 hold #2: watcher does not stamp unapplied concurrent edit B as reconciled after applying A", async () => {
  const a = "https://hold2-watch-a.example.ts.net";
  const b = "https://hold2-watch-b.example.ts.net";
  const path = readTier("user", "aperture", null).path!;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ gateway: false }));
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  let replace = true;
  unbind = bindT3ProviderInstances({
    read: async () => {
      if (replace) {
        replace = false;
        writeFileSync(path, JSON.stringify({ gateway: b }));
      }
      return t3.read();
    },
    apply: t3.apply,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  const stop = watchApertureSettings();
  try {
    writeFileSync(path, JSON.stringify({ gateway: a }));
    await expect
      .poll(async () => Object.keys(await t3.read()).toSorted())
      .toEqual(
        ["codex", apertureInstanceId(b, "messages"), apertureInstanceId(b, "responses")].toSorted(),
      );
    expect(readTier("user", "aperture", null).json).toMatchObject({ gateway: b });
    expect(Object.keys(await t3.read())).not.toContain(apertureInstanceId(a, "messages"));
  } finally {
    stop();
    globalThis.fetch = originalFetch;
  }
});

test("P46 hold #3: external firm-tier Aperture edits are watched and converge T3", async () => {
  const drive = mkdtempSync(join(tmpdir(), "pe-hold3-firm-"));
  const firm = join(drive, "04 PE Software Files", "Pe.Tools");
  const firmPath = join(firm, "Settings", "aperture.json");
  mkdirSync(dirname(firmPath), { recursive: true });
  writeFileSync(firmPath, JSON.stringify({ gateway }));
  const userPath = readTier("user", "aperture", null).path!;
  rmSync(userPath, { force: true });
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  let stop = () => {};
  try {
    expect(await reconcileAperture()).not.toHaveProperty("refused");
    expect(Object.keys(await t3.read())).toContain(apertureInstanceId(gateway, "messages"));

    stop = watchApertureSettings();
    const nextGateway = "https://next-firm.example.ts.net";
    writeFileSync(firmPath, JSON.stringify({ gateway: nextGateway }));
    await expect
      .poll(async () => Object.keys(await t3.read()).toSorted())
      .toEqual(
        [
          "codex",
          apertureInstanceId(nextGateway, "messages"),
          apertureInstanceId(nextGateway, "responses"),
        ].toSorted(),
      );
    const status = await apertureStatus(answering(listing));
    expect(status).toMatchObject({
      gateway: nextGateway,
      from: "firm",
      lanes: [{ state: "current" }, { state: "current" }],
    });
  } finally {
    stop();
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
    rmSync(drive, { recursive: true, force: true });
  }
});

test("P46 hold #4: boot never applies gateway A's cached models to gateway B saved while A's probe is in flight", async () => {
  const a = "https://hold4-boot-a.example.ts.net";
  const b = "https://hold4-boot-b.example.ts.net";
  const listingA = {
    data: [row("claude-from-a", ["/v1/messages"], { requires_client_auth: false })],
  };
  const listingB = {
    data: [row("claude-from-b", ["/v1/messages"], { requires_client_auth: false })],
  };
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const path = readTier("user", "aperture", null).path!;
  rmSync(path, { force: true });
  expect(await saveApertureGateway({ gateway: a }, answering(listingA))).not.toHaveProperty(
    "refused",
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith(a)) {
      await pending;
      return new Response(JSON.stringify(listingA));
    }
    return new Response(JSON.stringify(listingB));
  };
  try {
    const boot = refreshApertureOnStart(() => {});
    expect(await saveApertureGateway({ gateway: b }, answering(listingB))).not.toHaveProperty(
      "refused",
    );
    expect(await t3.read()).toMatchObject({
      [apertureInstanceId(b, "messages")]: { config: { customModels: ["claude-from-b"] } },
    });
    release();
    await boot;
    expect(readTier("user", "aperture", null).json).toMatchObject({ gateway: b });
    expect(await t3.read()).toMatchObject({
      [apertureInstanceId(b, "messages")]: { config: { customModels: ["claude-from-b"] } },
    });
  } finally {
    release();
    globalThis.fetch = originalFetch;
  }
});

test("P50: non-Aperture Settings Undo leaves live Aperture T3 lanes untouched and succeeds even if T3/gateway fail", async () => {
  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  let applyCalls = 0;
  unbind = bindT3ProviderInstances({
    read: () => t3.read(),
    apply: (mutations) => {
      applyCalls += 1;
      return t3.apply(mutations);
    },
  });
  const aperturePath = readTier("user", "aperture", null).path!;
  rmSync(aperturePath, { force: true });
  expect(await saveApertureGateway({ gateway }, answering(listing))).not.toHaveProperty("refused");
  const liveBefore = await t3.read();
  applyCalls = 0;

  // Save and Undo an unrelated setting (`toolbar`) while Aperture lanes are live.
  const toolbarPath = readTier("user", "toolbar", null).path!;
  mkdirSync(dirname(toolbarPath), { recursive: true });
  writeFileSync(toolbarPath, JSON.stringify({ ribbon: "page:@pages/before" }));
  const savedToolbar = writeSettingTier({
    owner: "toolbar",
    tier: "user",
    path: ["ribbon"],
    value: "page:@pages/after",
    expectedSha256: readTier("user", "toolbar", null).sha256,
  });
  expect(savedToolbar).toMatchObject({ ok: true });

  const h = settingsTimelineHarness();
  const timeline = await h.read();
  expect(timeline.undo).toMatchObject({ home: toolbarPath });
  expect(await h.undo(timeline.undo)).toMatchObject({ ok: true });
  expect(readTier("user", "toolbar", null).json).toEqual({ ribbon: "page:@pages/before" });
  expect(applyCalls).toBe(0);
  expect(await t3.read()).toEqual(liveBefore);

  // Also verify non-Aperture Undo still succeeds when both T3 and gateway are unavailable.
  const savedAgain = writeSettingTier({
    owner: "toolbar",
    tier: "user",
    path: ["ribbon"],
    value: "page:@pages/after-2",
    expectedSha256: readTier("user", "toolbar", null).sha256,
  });
  expect(savedAgain).toMatchObject({ ok: true });
  unbind();
  unbind = bindT3ProviderInstances({
    read: async () => {
      throw Error("T3 unavailable");
    },
    apply: async () => {
      throw Error("T3 unavailable");
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = refusing;
  try {
    const timeline2 = await h.read();
    expect(timeline2.undo).toMatchObject({ home: toolbarPath });
    expect(await h.undo(timeline2.undo)).toMatchObject({ ok: true });
    expect(readTier("user", "toolbar", null).json).toEqual({ ribbon: "page:@pages/before" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("P51: changing the firm home via writeHomesConfig reconciles Aperture T3 lanes to the new firm default", async () => {
  const drive = mkdtempSync(join(tmpdir(), "pe-p51-firm-home-"));
  const firmA = join(drive, "firm-a", "04 PE Software Files", "Pe.Tools");
  const firmB = join(drive, "firm-b", "04 PE Software Files", "Pe.Tools");
  const gwA = "https://p51-firm-a.example.ts.net";
  const gwB = "https://p51-firm-b.example.ts.net";
  mkdirSync(join(firmA, "Settings"), { recursive: true });
  mkdirSync(join(firmB, "Settings"), { recursive: true });
  writeFileSync(join(firmA, "Settings", "aperture.json"), JSON.stringify({ gateway: gwA }));
  writeFileSync(join(firmB, "Settings", "aperture.json"), JSON.stringify({ gateway: gwB }));
  const userPath = readTier("user", "aperture", null).path!;
  rmSync(userPath, { force: true });

  const t3 = fakeProviderInstances({ codex: { driver: "codex" } });
  unbind = bindT3ProviderInstances(t3);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = answering(listing);
  try {
    await writeHomesConfig({ firm: firmA });
    await expect
      .poll(async () => Object.keys(await t3.read()).toSorted())
      .toEqual(
        [
          "codex",
          apertureInstanceId(gwA, "messages"),
          apertureInstanceId(gwA, "responses"),
        ].toSorted(),
      );

    await writeHomesConfig({ firm: firmB });
    await expect
      .poll(async () => Object.keys(await t3.read()).toSorted())
      .toEqual(
        [
          "codex",
          apertureInstanceId(gwB, "messages"),
          apertureInstanceId(gwB, "responses"),
        ].toSorted(),
      );

    await writeHomesConfig({ firm: null });
    await expect.poll(() => t3.read()).toEqual({ codex: { driver: "codex" } });
  } finally {
    globalThis.fetch = originalFetch;
    await writeHomesConfig({ firm: null }).catch(() => {});
    rmSync(drive, { recursive: true, force: true });
  }
});
