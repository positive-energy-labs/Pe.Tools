import {
  apertureFamilies,
  apertureGatewaySchema,
  apertureSaveSchema,
  apertureStatusSchema,
  defaultApertureGateway,
} from "@pe/host-contracts/aperture";
import { z } from "zod";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Refused, type RequestIdentityValue } from "@pe/host-core";
import { readTier } from "@pe/host-internal/settings-files";
import type { Context } from "effect";
import type { HomesServices } from "./home-apply.ts";
import { writeSettingTierThen } from "./tiered-settings.ts";

const apertureModelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/);

type ApertureFamily = (typeof apertureFamilies)[number];

type ApertureStatus = z.infer<typeof apertureStatusSchema>;

type SetupStatus =
  | "skipped"
  | "checked"
  | "current"
  | "installed"
  | "updated"
  | "retry"
  | "blocked";
export interface T3ProviderInstances {
  read(): Promise<Readonly<Record<string, unknown>>>;
  apply(
    mutations: readonly unknown[],
    initialModel?: { instanceId: string; model: string },
  ): Promise<Readonly<Record<string, unknown>>>;
  maintain?(input: {
    instanceId: string;
    release: string;
  }): Promise<{ status: SetupStatus; detail?: string }>;
  readonly listKnownModels?: () => Promise<Readonly<Record<string, ReadonlyArray<string>>>>;
  readonly setHiddenModels?: (
    hiddenByInstance: Readonly<Record<string, ReadonlyArray<string>>>,
  ) => Promise<void>;
}

export interface T3McpServers {
  readonly upsert: (
    name: string,
    config: {
      readonly transport: { readonly type: "http"; readonly url: string };
      readonly enabled?: boolean;
    },
  ) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
}

let t3: T3ProviderInstances | undefined;
let t3Mcp: T3McpServers | undefined;
let t3ApertureHomeRoot: string | undefined;
export function bindT3ProviderInstances(
  seam: T3ProviderInstances,
  mcpServers?: T3McpServers,
  apertureHomeRoot?: string,
) {
  t3 = seam;
  t3Mcp = mcpServers;
  t3ApertureHomeRoot = apertureHomeRoot;
  return () => {
    if (t3 === seam) {
      t3 = undefined;
      t3Mcp = undefined;
      t3ApertureHomeRoot = undefined;
    }
  };
}

const apertureHomePath = (family: ApertureFamily): string | undefined =>
  t3ApertureHomeRoot
    ? join(t3ApertureHomeRoot, family === "messages" ? "claude" : "codex")
    : undefined;

function ensureApertureHomes() {
  for (const family of apertureFamilies) {
    const dir = apertureHomePath(family);
    if (dir) mkdirSync(dir, { recursive: true });
  }
}

type GatewayModel = {
  id: string;
  requiresClientAuth?: boolean;
  locked?: boolean | "malformed";
  endpoints?: readonly string[];
};
const modelRow = z.object({
  id: apertureModelIdSchema,
  supported_endpoints: z.array(z.string()).optional().catch(undefined),
  metadata: z
    .object({
      locked: z.unknown().optional(),
      provider: z
        .object({ requires_client_auth: z.boolean().optional().catch(undefined) })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
});
const modelList = z.object({ data: z.array(z.unknown()) });
const modelListLimit = 1_000_000;

async function readTextBounded(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

type GatewayReading = { ok: true; models: GatewayModel[] } | { ok: false; problem: string };

async function readGatewayModels(
  gateway: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GatewayReading> {
  let payload: unknown;
  try {
    const response = await fetchImpl(`${gateway}/v1/models`, {
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { ok: false, problem: `The gateway answered ${response.status}.` };
    }
    const text = await readTextBounded(response.body, modelListLimit);
    if (text === null) return { ok: false, problem: "The model list is too large." };
    payload = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      problem:
        error instanceof SyntaxError
          ? "The gateway's model list is not JSON."
          : "The gateway did not answer. Check the address and your network.",
    };
  }
  const list = modelList.safeParse(payload);
  if (!list.success) return { ok: false, problem: "The gateway's model list has no data." };
  return {
    ok: true,
    models: list.data.data.flatMap((value) => {
      const row = modelRow.safeParse(value);
      if (!row.success) return [];
      const { id, supported_endpoints, metadata } = row.data;
      const auth = metadata?.provider?.requires_client_auth;
      return [
        {
          id,
          ...(auth === undefined ? {} : { requiresClientAuth: auth }),
          ...(metadata && Object.hasOwn(metadata, "locked")
            ? { locked: typeof metadata.locked === "boolean" ? metadata.locked : "malformed" }
            : {}),
          ...(supported_endpoints ? { endpoints: supported_endpoints } : {}),
        } satisfies GatewayModel,
      ];
    }),
  };
}

const lanes = {
  messages: { endpoint: "/v1/messages", prefix: "claude-", label: "Aperture Claude" },
  responses: { endpoint: "/v1/responses", prefix: "gpt-", label: "Aperture Codex" },
} as const satisfies Record<ApertureFamily, unknown>;

function laneModels(models: readonly GatewayModel[], family: ApertureFamily): string[] {
  const { endpoint, prefix } = lanes[family];
  return [
    ...new Set(
      models
        .filter(
          (model) =>
            model.endpoints?.includes(endpoint) &&
            model.requiresClientAuth === false &&
            (model.locked === undefined || model.locked === false) &&
            model.id.startsWith(prefix),
        )
        .map((model) => model.id),
    ),
  ].toSorted();
}

const antigravityInstanceId = "antigravity";
const ownedId = /^aperture-(messages|responses)-[0-9a-f]{10}$/;
async function clearManagedInstances(seam: T3ProviderInstances) {
  const existing = await seam.read();
  const removals = Object.keys(existing)
    .filter((id) => ownedId.test(id))
    .toSorted()
    .map((instanceId) => ({ operation: "remove", instanceId }));
  return removals.length ? seam.apply(removals) : existing;
}
const apertureInstanceId = (gateway: string, family: ApertureFamily) =>
  `aperture-${family}-${createHash("sha256").update(gateway).digest("hex").slice(0, 10)}`;

const mcpUrl = (gateway: string) => `${gateway}/v1/mcp`;
const cliToken = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const tomlSetting = (key: string, value: string | boolean) => `${key}=${JSON.stringify(value)}`;

function apertureInstance(
  gateway: string,
  family: ApertureFamily,
  models: readonly string[],
  existing?: unknown,
): Record<string, unknown> {
  const previous = z
    .object({
      enabled: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(existing ?? {});
  const { enabled } = previous;
  const common = {
    displayName: lanes[family].label,
    ...(enabled === undefined ? {} : { enabled }),
  };
  const { launchArgs: _prevLaunchArgs, ...restConfig } = previous.config ?? {};
  const homePath = apertureHomePath(family);
  if (family === "messages")
    return {
      driver: "claudeAgent",
      ...common,
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: gateway, sensitive: false },
        { name: "ANTHROPIC_AUTH_TOKEN", value: "aperture", sensitive: false },
        { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
        { name: "ANTHROPIC_CUSTOM_HEADERS", value: "", sensitive: false },
        { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "", sensitive: false },
        { name: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", value: "", sensitive: false },
        { name: "CLAUDE_CODE_USE_BEDROCK", value: "0", sensitive: false },
        { name: "CLAUDE_CODE_USE_VERTEX", value: "0", sensitive: false },
        { name: "CLAUDE_CODE_USE_FOUNDRY", value: "0", sensitive: false },
      ],
      config: {
        ...restConfig,
        ...(homePath ? { homePath } : {}),
        customModels: [...models],
      },
    };
  return {
    driver: "codex",
    ...common,
    environment: [
      { name: "OPENAI_API_KEY", value: "", sensitive: false },
      { name: "CODEX_API_KEY", value: "", sensitive: false },
      { name: "OPENAI_BASE_URL", value: "", sensitive: false },
    ],
    config: {
      ...restConfig,
      ...(homePath ? { homePath } : {}),
      customModels: [...models],
      launchArgs: [
        tomlSetting("model_provider", "aperture"),
        tomlSetting("model_providers.aperture.name", "Aperture"),
        tomlSetting("model_providers.aperture.base_url", `${gateway}/v1`),
        tomlSetting("model_providers.aperture.wire_api", "responses"),
        tomlSetting("model_providers.aperture.requires_openai_auth", false),
      ]
        .map((setting) => `-c ${cliToken(setting)}`)
        .join(" "),
    },
  };
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

function planAperture(
  gateway: string,
  models: readonly GatewayModel[],
  current: Readonly<Record<string, unknown>>,
  options: { remove?: "all" | "other-gateways" | "none" } = {},
) {
  const remove = options.remove ?? "all";
  const desired = new Map(
    apertureFamilies.flatMap((family) => {
      const ids = laneModels(models, family);
      const id = apertureInstanceId(gateway, family);
      return ids.length ? [[id, apertureInstance(gateway, family, ids, current[id])] as const] : [];
    }),
  );
  const currentGatewayIds = new Set(
    apertureFamilies.map((family) => apertureInstanceId(gateway, family)),
  );
  return [
    ...[...desired]
      .filter(([id, instance]) => canonical(current[id]) !== canonical(instance))
      .map(([instanceId, instance]) => ({ operation: "upsert", instanceId, instance })),
    ...(remove === "none"
      ? []
      : Object.keys(current)
          .filter(
            (id) =>
              ownedId.test(id) &&
              !desired.has(id) &&
              (remove === "all" || !currentGatewayIds.has(id)),
          )
          .toSorted()
          .map((instanceId) => ({ operation: "remove", instanceId }))),
  ];
}

function readGatewayValue(tier: "user" | "firm"): unknown {
  const json = readTier(tier, "aperture", null).json;
  return json && typeof json === "object" && "gateway" in json ? json.gateway : undefined;
}

function parseOrigin(value: unknown): string | null {
  const parsed = apertureGatewaySchema.safeParse(value);
  return parsed.success ? parsed.data.replace(/\/$/, "") : null;
}

export const apertureGatewayOrigin = () => savedGateway().gateway;

function savedGateway(): {
  gateway: string | null;
  from: "user" | "firm" | null;
  firmGateway: string | null;
  off: boolean;
  bad: boolean;
} {
  const firmValue = readGatewayValue("firm") ?? defaultApertureGateway;
  const firmGateway = parseOrigin(firmValue);
  const userValue = readGatewayValue("user");
  if (userValue === false)
    return { gateway: null, from: "user", firmGateway, off: true, bad: false };
  if (userValue !== undefined && userValue !== null) {
    const origin = parseOrigin(userValue);
    return origin
      ? { gateway: origin, from: "user", firmGateway, off: false, bad: false }
      : { gateway: null, from: "user", firmGateway, off: false, bad: true };
  }
  if (firmValue !== false) {
    return firmGateway
      ? { gateway: firmGateway, from: "firm", firmGateway, off: false, bad: false }
      : { gateway: null, from: "firm", firmGateway: null, off: false, bad: true };
  }
  return { gateway: null, from: "firm", firmGateway: null, off: true, bad: false };
}

function statusOf(
  saved: ReturnType<typeof savedGateway>,
  reading: GatewayReading | null,
  current: Readonly<Record<string, unknown>> | null,
): ApertureStatus {
  const { gateway, from, firmGateway } = saved;
  const base = { gateway, from, firmGateway, t3: current !== null };
  if (!gateway || !reading)
    return {
      ...base,
      reading: saved.off
        ? { state: "off" }
        : saved.bad
          ? { state: "unreachable", problem: "The saved gateway is not an http(s) origin." }
          : { state: "unconfigured" },
      lanes: [],
    };
  if (!reading.ok)
    return {
      ...base,
      reading: { state: "unreachable", problem: reading.problem },
      lanes: apertureFamilies.flatMap((family) => {
        const instanceId = apertureInstanceId(gateway, family);
        return current?.[instanceId] === undefined
          ? []
          : [{ family, instanceId, label: lanes[family].label, state: "unchecked", mcp: true }];
      }),
    };
  const models = Object.fromEntries(
    apertureFamilies.map((family) => [family, laneModels(reading.models, family)]),
  ) as Record<ApertureFamily, string[]>;
  const offered = new Set(Object.values(models).flat());
  return {
    ...base,
    reading: {
      state: "reachable",
      models,
      withheld: new Set(reading.models.map((m) => m.id).filter((id) => !offered.has(id))).size,
    },
    lanes: apertureFamilies.flatMap((family) => {
      if (!models[family].length) return [];
      const instanceId = apertureInstanceId(gateway, family);
      const held = current?.[instanceId];
      const want = apertureInstance(gateway, family, models[family], held);
      return [
        {
          family,
          instanceId,
          label: lanes[family].label,
          state:
            held === undefined
              ? "missing"
              : canonical(held) === canonical(want)
                ? "current"
                : "stale",
          mcp: true,
        },
      ];
    }),
  };
}

export async function apertureStatus(
  fetchImpl?: typeof fetch,
): Promise<ApertureStatus | ApertureRefusal> {
  const saved = savedGateway();
  try {
    const [reading, current] = await Promise.all([
      saved.gateway ? readGatewayModels(saved.gateway, fetchImpl) : null,
      t3?.read() ?? null,
    ]);
    return statusOf(saved, reading, current);
  } catch (error) {
    return t3Unavailable(error);
  }
}

export type ApertureRefusal = {
  refused: true;
  status: number;
  message: string;
};
const t3Unavailable = (error: unknown): ApertureRefusal => ({
  refused: true,
  status: 503,
  message: `T3 settings are unavailable: ${error instanceof Error ? error.message : String(error)}`,
});

let apertureQueue: Promise<void> = Promise.resolve();
async function withApertureLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = apertureQueue;
  let release!: () => void;
  apertureQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

async function syncApertureHiddenModels(
  gateway: string,
  models: readonly GatewayModel[],
  seam: T3ProviderInstances,
) {
  if (!seam.listKnownModels || !seam.setHiddenModels) return;
  const knownByInstance = await seam.listKnownModels();
  const exposedByInstance = new Map(
    apertureFamilies.map((family) => [
      apertureInstanceId(gateway, family),
      new Set(laneModels(models, family)),
    ]),
  );
  const hiddenByInstance: Record<string, ReadonlyArray<string>> = {};
  for (const [instanceId, known] of Object.entries(knownByInstance)) {
    if (!ownedId.test(instanceId)) continue;
    const exposed = exposedByInstance.get(instanceId);
    if (!exposed) continue;
    hiddenByInstance[instanceId] = known.filter((model) => !exposed.has(model));
  }
  if (Object.keys(hiddenByInstance).length) await seam.setHiddenModels(hiddenByInstance);
}

async function syncApertureMcp(gateway: string | null, mcp: T3McpServers | undefined) {
  if (!mcp) return;
  if (gateway)
    await mcp.upsert("aperture", {
      transport: { type: "http", url: mcpUrl(gateway) },
      enabled: true,
    });
  else await mcp.remove("aperture");
}

export async function saveApertureGateway(
  body: unknown,
  services: Context.Context<HomesServices>,
  identity: RequestIdentityValue,
  fetchImpl?: typeof fetch,
): Promise<ApertureStatus | ApertureRefusal> {
  const parsed = apertureSaveSchema.safeParse(body);
  if (!parsed.success)
    return { refused: true, status: 400, message: "Enter an http(s) address with no path." };
  if (!t3)
    return { refused: true, status: 503, message: "Pe is running outside T3: no T3 settings." };
  const t3Refused = (error: unknown) =>
    new Refused({
      problem: "t3.unavailable",
      status: 503,
      message: `T3 settings are unavailable: ${error instanceof Error ? error.message : String(error)}`,
    });
  const keepThen = async (
    value: string | false,
    change: () => Promise<Readonly<Record<string, unknown>>>,
    keep = true,
  ): Promise<{ ok: true; current: Readonly<Record<string, unknown>> } | ApertureRefusal> => {
    const user = readTier("user", "aperture", null);
    const userGateway =
      user.json !== null && typeof user.json === "object" && "gateway" in user.json
        ? user.json.gateway
        : undefined;
    if (!keep || userGateway === value)
      return change().then(
        (current) => ({ ok: true as const, current }),
        (error: unknown) => t3Unavailable(error),
      );
    const wrote = await writeSettingTierThen(
      {
        owner: "aperture",
        tier: "user",
        path: ["gateway"],
        value,
        expectedSha256: user.sha256,
      },
      { managedBy: "PUT /pe/aperture", services, identity },
      change,
      t3Refused,
    );
    return wrote.ok
      ? { ok: true, current: wrote.result }
      : { refused: true, status: wrote.status, message: wrote.message };
  };
  if (parsed.data.gateway === null) {
    return withApertureLock(async () => {
      const seam = t3;
      if (!seam)
        return { refused: true, status: 503, message: "Pe is running outside T3: no T3 settings." };
      const current = await keepThen(false, async () => {
        const next = await clearManagedInstances(seam);
        await syncApertureMcp(null, t3Mcp);
        return next;
      });
      return "ok" in current ? statusOf(savedGateway(), null, current.current) : current;
    });
  }
  const gateway = parsed.data.gateway.replace(/\/$/, "");
  const reading = await readGatewayModels(gateway, fetchImpl);
  if (!reading.ok) return { refused: true, status: 502, message: reading.problem };
  return withApertureLock(async () => {
    const seam = t3;
    if (!seam)
      return { refused: true, status: 503, message: "Pe is running outside T3: no T3 settings." };
    const saved = savedGateway();
    const current = await keepThen(
      gateway,
      async () => {
        const mutations = planAperture(gateway, reading.models, await seam.read(), {
          remove: saved.gateway !== gateway ? "all" : "other-gateways",
        });
        ensureApertureHomes();
        const next = mutations.length
          ? await seam.apply(mutations, initialApertureModel(gateway, reading.models))
          : await seam.read();
        await syncApertureHiddenModels(gateway, reading.models, seam);
        await syncApertureMcp(gateway, t3Mcp);
        return next;
      },
      saved.gateway !== gateway,
    );
    return "ok" in current ? statusOf(savedGateway(), reading, current.current) : current;
  });
}

function initialApertureModel(gateway: string, models: readonly GatewayModel[]) {
  return apertureFamilies.flatMap((family) => {
    const preferred = family === "messages" ? "claude-opus-5-5" : "gpt-6.2-sol";
    return laneModels(models, family).includes(preferred)
      ? [{ instanceId: apertureInstanceId(gateway, family), model: preferred }]
      : [];
  })[0];
}

async function refreshAperture(
  log: (line: string) => void,
  release?: string,
  report?: (counters: {
    harness: "claude" | "codex";
    setupStatus: SetupStatus | "started" | "failed";
    count: number;
    durationMs: number;
  }) => void,
) {
  const seam = t3;
  if (!seam) return;
  const readings = new Map<string, GatewayModel[]>();
  let failures = 0;
  for (let attempt = 0; t3 === seam && attempt < 30; attempt++) {
    const { gateway, off } = savedGateway();
    if (!gateway && !off) return;
    if (gateway && !readings.has(gateway)) {
      const reading = await readGatewayModels(gateway);
      if (!reading.ok) {
        log(`aperture: ${gateway} unreachable at start: ${reading.problem}`);
        if (++failures >= 6) return;
        await delay(1000 * 2 ** failures, undefined, { ref: false });
        continue;
      }
      readings.set(gateway, reading.models);
    }
    const step = await withApertureLock(async () => {
      const currentSaved = savedGateway();
      if (t3 !== seam) return "done" as const;
      if (currentSaved.gateway !== gateway || currentSaved.off !== off) return "reread" as const;
      try {
        if (off) {
          await clearManagedInstances(seam);
          await syncApertureMcp(null, t3Mcp);
          return "done" as const;
        }
        const existing = await seam.read();
        const models = gateway && readings.get(gateway);
        if (!gateway || !models) return "reread" as const;
        const mutations = planAperture(gateway, models, existing, { remove: "none" });
        ensureApertureHomes();
        const current = mutations.length
          ? await seam.apply(mutations, initialApertureModel(gateway, models))
          : existing;
        await syncApertureHiddenModels(gateway, models, seam);
        await syncApertureMcp(gateway, t3Mcp);
        log(`aperture: ${mutations.length} lane change(s) for ${currentSaved.gateway}`);
        return apertureFamilies.flatMap((family) => {
          const id = apertureInstanceId(gateway, family);
          const instance = current[id];
          if (!instance || !laneModels(models, family).length) return [];
          return typeof instance === "object" && "enabled" in instance && instance.enabled === false
            ? []
            : [{ instanceId: id, family }];
        });
      } catch {
        return "retry" as const;
      }
    });
    if (step === "done") return;
    if (Array.isArray(step)) {
      if (!release || !seam.maintain) return;
      await Promise.all(
        step.map(({ instanceId, family }) =>
          maintainInstance({
            seam,
            instanceId,
            release,
            log,
            stillValid: () => t3 === seam && savedGateway().gateway === gateway,
            report:
              report &&
              ((setupStatus, count, durationMs) =>
                report({
                  harness: family === "messages" ? "claude" : "codex",
                  setupStatus,
                  count,
                  durationMs,
                })),
          }),
        ),
      );
      return;
    }
    if (step === "retry" && attempt + 1 < 30) {
      await delay(1000, undefined, { ref: false });
    }
  }
  log("aperture: T3 settings never became ready; lanes left as they were");
}

async function maintainInstance(input: {
  seam: T3ProviderInstances;
  instanceId: string;
  release: string;
  log: (line: string) => void;
  stillValid: () => boolean;
  report?: (
    setupStatus: SetupStatus | "started" | "failed",
    count: number,
    durationMs: number,
  ) => void;
}) {
  const { seam, instanceId, release, log, stillValid, report } = input;
  for (let retry = 0; retry < 5; retry++) {
    if (!stillValid()) return;
    const start = performance.now();
    const observe = (setupStatus: SetupStatus | "started" | "failed") =>
      report?.(setupStatus, retry + 1, Math.round(performance.now() - start));
    observe("started");
    const result: { status: SetupStatus; detail?: string } = await seam.maintain!({
      instanceId,
      release,
    }).catch(() => ({ status: "retry" as const }));
    observe(result.status === "retry" && retry === 4 ? "failed" : result.status);
    if (result.status === "blocked") {
      log(`aperture: ${instanceId} blocked: ${result.detail ?? "policy"}`);
      return;
    }
    log(`aperture: ${instanceId} maintenance ${result.status}`);
    if (result.status !== "retry" || retry === 4) return;
    await delay(5000 * 2 ** retry, undefined, { ref: false });
  }
}

async function maintainAntigravity(
  seam: T3ProviderInstances,
  release: string,
  log: (line: string) => void,
) {
  try {
    const instance = (await seam.read())[antigravityInstanceId];
    const held = instance && typeof instance === "object" ? instance : {};
    if ("enabled" in held && held.enabled === false) return;
    if ("driver" in held && held.driver !== antigravityInstanceId) return;
    await maintainInstance({
      seam,
      instanceId: antigravityInstanceId,
      release,
      log,
      stillValid: () => t3 === seam,
    });
  } catch (error) {
    log(
      `aperture: ${antigravityInstanceId} maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function refreshApertureOnStart(
  log: (line: string) => void,
  release?: string,
  report?: Parameters<typeof refreshAperture>[2],
) {
  const seam = t3;
  if (!seam) return;
  await Promise.all([
    release && seam.maintain ? maintainAntigravity(seam, release, log) : undefined,
    refreshAperture(log, release, report),
  ]);
}
