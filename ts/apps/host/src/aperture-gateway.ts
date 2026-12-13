import {
  apertureFamilies,
  apertureGatewaySchema,
  apertureSaveSchema,
  apertureStatusSchema,
} from "@pe/host-contracts/aperture";
import { z } from "zod";
/**
 * The Aperture gateway lane (ADR 0068; MAP `wa-aperture-gateway`). Pe keeps one value, the gateway
 * URL (`Settings/aperture.json`, user tier over firm tier). From `GET <gateway>/v1/models` it derives
 * one T3 provider instance per wire family (`/v1/messages` -> Claude, `/v1/responses` -> Codex) and
 * writes them through T3's own settings path (`T3PluginHost.providerInstances`). The model list is a
 * reading, never stored. A gateway that does not answer changes nothing. A save is file first
 * (ADR 0072 seam 5): the tier file lands, then T3 is changed; when T3 refuses, the file is put
 * back and the answer says so, so an error never leaves T3 changed behind "Nothing changed".
 *
 * MCP: this T3 fork has no settings-held MCP servers yet (upstream added `mcpServers` after the
 * fork base), so the Aperture MCP (`<gateway>/v1/mcp`, named `aperture`) rides each Aperture
 * instance's launch arguments. Those add a server and strip none: no custom home is set, so the
 * engines still load the person's own settings and MCP servers (SEAMS P9).
 */
import { createHash } from "node:crypto";

import { Refused, type RequestIdentityValue } from "@pe/host-core";
import { readTier } from "@pe/host-internal/settings-files";
import type { Context } from "effect";
import type { HomesServices } from "./home-apply.ts";
import { writeSettingTierThen } from "./tiered-settings.ts";

/** Bounded, control-char-free model id allowlist for `GET <gateway>/v1/models` rows. */
const apertureModelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/);

type ApertureFamily = (typeof apertureFamilies)[number];

type ApertureStatus = z.infer<typeof apertureStatusSchema>;

/** The T3 plugin-host seam, as `t3code-pe` serves it: plain JSON, decoded on T3's side. */
export interface T3ProviderInstances {
  read(): Promise<Readonly<Record<string, unknown>>>;
  apply(mutations: readonly unknown[]): Promise<Readonly<Record<string, unknown>>>;
}

// Process-scoped like T3's own plugin hooks: one T3 server mounts one Pe plugin. Routes reach the
// seam here instead of threading it through every app layer; unbound means Pe runs outside T3.
let t3: T3ProviderInstances | undefined;
export function bindT3ProviderInstances(seam: T3ProviderInstances) {
  t3 = seam;
  return () => void (t3 === seam && (t3 = undefined));
}

// --- Wire: `GET <gateway>/v1/models`, decoded here (shape from the pre-Wave-3 gateway-models.ts).
export type GatewayModel = {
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

export type GatewayReading = { ok: true; models: GatewayModel[] } | { ok: false; problem: string };

async function readGatewayModels(
  gateway: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GatewayReading> {
  let payload: unknown;
  try {
    const response = await fetchImpl(`${gateway}/v1/models`, {
      credentials: "omit",
      // A followed redirect could leave the gateway.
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

// --- Derivation: pure, so idempotency is a property of the function.
const lanes = {
  messages: { endpoint: "/v1/messages", prefix: "claude-", label: "Aperture Claude" },
  responses: { endpoint: "/v1/responses", prefix: "gpt-", label: "Aperture Codex" },
} as const satisfies Record<ApertureFamily, unknown>;

/**
 * Models the gateway pays for: on the family's endpoint, unlocked, needing no client credential (the
 * instance carries none), and in the engine's own family (a namespaced id has no native driver
 * capabilities to borrow).
 */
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

const ownedId = /^aperture-(messages|responses)-[0-9a-f]{10}$/;
const apertureInstanceId = (gateway: string, family: ApertureFamily) =>
  `aperture-${family}-${createHash("sha256").update(gateway).digest("hex").slice(0, 10)}`;

const mcpUrl = (gateway: string) => `${gateway}/v1/mcp`;
// Encodes a CLI argument token for T3's `tokenizeCliArgs` (single-quoted, escaping `'`).
const cliToken = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
// Encodes a Codex `-c key=value` TOML basic string setting via JSON string escaping.
const tomlSetting = (key: string, value: string) => `${key}=${JSON.stringify(value)}`;

/** The T3 `ProviderInstanceConfig` (wire form) a family derives. Only `enabled` is kept from T3. */
function apertureInstance(
  gateway: string,
  family: ApertureFamily,
  models: readonly string[],
  existing?: unknown,
): Record<string, unknown> {
  const enabled = z.object({ enabled: z.boolean() }).safeParse(existing).data?.enabled;
  const common = {
    displayName: lanes[family].label,
    ...(enabled === undefined ? {} : { enabled }),
  };
  if (family === "messages")
    return {
      driver: "claudeAgent",
      ...common,
      environment: [{ name: "ANTHROPIC_BASE_URL", value: gateway, sensitive: false }],
      config: {
        customModels: [...models],
        launchArgs: `--mcp-config ${cliToken(
          JSON.stringify({ mcpServers: { aperture: { type: "http", url: mcpUrl(gateway) } } }),
        )}`,
      },
    };
  return {
    driver: "codex",
    ...common,
    config: {
      customModels: [...models],
      launchArgs: [
        tomlSetting("model_provider", "aperture"),
        tomlSetting("model_providers.aperture.name", "Aperture"),
        tomlSetting("model_providers.aperture.base_url", `${gateway}/v1`),
        tomlSetting("model_providers.aperture.wire_api", "responses"),
        tomlSetting("mcp_servers.aperture.url", mcpUrl(gateway)),
      ]
        .map((setting) => `-c ${cliToken(setting)}`)
        .join(" "),
    },
  };
}

/** Key-order-independent equality for JSON values. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

/**
 * What T3 must change so its Aperture instances match the reading: an upsert per family whose
 * instance differs, and (when `remove` permits) a removal per Pe-owned instance the reading no
 * longer derives. Start-up refresh passes `remove: "none"` so a transient empty reading never
 * wipes lanes without a person in the loop; explicit saves remove stale lanes. Instances Pe does
 * not own are never named.
 */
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

// --- The gateway URL Pe keeps: user tier over firm tier (explicit `false` at user tier stays off).
function readGatewayValue(tier: "user" | "firm"): unknown {
  const json = readTier(tier, "aperture", null).json;
  return json && typeof json === "object" && "gateway" in json ? json.gateway : undefined;
}

function parseOrigin(value: unknown): string | null {
  const parsed = apertureGatewaySchema.safeParse(value);
  return parsed.success ? parsed.data.replace(/\/$/, "") : null;
}

function savedGateway(): {
  gateway: string | null;
  from: "user" | "firm" | null;
  firmGateway: string | null;
  off: boolean;
  bad: boolean;
} {
  const firmValue = readGatewayValue("firm");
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
  if (firmValue !== undefined && firmValue !== null && firmValue !== false) {
    return firmGateway
      ? { gateway: firmGateway, from: "firm", firmGateway, off: false, bad: false }
      : { gateway: null, from: "firm", firmGateway: null, off: false, bad: true };
  }
  return { gateway: null, from: null, firmGateway: null, off: false, bad: false };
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
/** T3 answers its settings only once they have loaded (a few seconds after start). */
const t3Unavailable = (error: unknown): ApertureRefusal => ({
  refused: true,
  status: 503,
  message: `T3 settings are unavailable: ${error instanceof Error ? error.message : String(error)}`,
});

// One in-process mutex so concurrent saves and start-up refresh retries never interleave.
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

/** Probe, provision T3 first, and only after apply succeeds keep the URL at the user tier.
 * Passing `gateway: null` is an explicit clear: removes all Pe-owned lanes and clears the user tier. */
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
  /** File first: keep `value` at the user tier, then `change` T3; a T3 failure puts the file back. */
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
        const existing = await seam.read();
        const removals = Object.keys(existing)
          .filter((id) => ownedId.test(id))
          .toSorted()
          .map((instanceId) => ({ operation: "remove", instanceId }));
        return removals.length ? seam.apply(removals) : existing;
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
        return mutations.length ? seam.apply(mutations) : seam.read();
      },
      saved.gateway !== gateway,
    );
    return "ok" in current ? statusOf(savedGateway(), reading, current.current) : current;
  });
}

/**
 * On plugin start: bring T3 in line with the saved gateway (a firm default provisions without a
 * click). T3's settings come up after the plugin loads, so a not-ready seam is retried briefly.
 * Boot refresh only upserts and never removes, and re-reads the saved gateway on every retry so
 * a newer save in the boot window is never undone.
 */
export async function refreshApertureOnStart(log: (line: string) => void) {
  let cached: { gateway: string; models: GatewayModel[] } | null = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const { gateway } = savedGateway();
    if (!gateway || !t3) return;
    if (!cached || cached.gateway !== gateway) {
      const reading = await readGatewayModels(gateway);
      if (!reading.ok) return log(`aperture: ${gateway} unreachable at start: ${reading.problem}`);
      cached = { gateway, models: reading.models };
    }
    const step = await withApertureLock(async () => {
      const currentSaved = savedGateway();
      const seam = t3;
      if (!currentSaved.gateway || !seam) return "done" as const;
      if (currentSaved.gateway !== cached!.gateway) return "reread" as const;
      try {
        const mutations = planAperture(currentSaved.gateway, cached!.models, await seam.read(), {
          remove: "none",
        });
        if (mutations.length) await seam.apply(mutations);
        log(`aperture: ${mutations.length} lane change(s) for ${currentSaved.gateway}`);
        return "done" as const;
      } catch {
        return "retry" as const;
      }
    });
    if (step === "done") return;
    if (step === "retry" && attempt + 1 < 30) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  log("aperture: T3 settings never became ready; lanes left as they were");
}
