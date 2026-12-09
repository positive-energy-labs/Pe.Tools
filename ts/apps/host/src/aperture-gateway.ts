/**
 * The Aperture gateway lane (ADR 0068; MAP `wa-aperture-gateway`). Pe keeps one value, the gateway
 * URL (`Settings/aperture.json`, user tier over firm tier). From `GET <gateway>/v1/models` it derives
 * one T3 provider instance per wire family (`/v1/messages` -> Claude, `/v1/responses` -> Codex) and
 * writes them through T3's own settings path (`T3PluginHost.providerInstances`). The model list is a
 * reading, never stored. A gateway that does not answer changes nothing.
 *
 * MCP: this T3 fork has no settings-held MCP servers yet (upstream added `mcpServers` after the
 * fork base), so the Aperture MCP (`<gateway>/v1/mcp`, named `aperture`) rides each Aperture
 * instance's launch arguments. Those add a server and strip none: no custom home is set, so the
 * engines still load the person's own settings and MCP servers (SEAMS P9).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  apertureFamilies,
  apertureGatewaySchema,
  apertureModelIdSchema,
  apertureSaveSchema,
  type ApertureFamily,
  type ApertureStatus,
} from "@pe/host-contracts/aperture";
import type { HomeWrite } from "@pe/host-contracts/kinds";
import { readTier } from "@pe/host-internal/settings-files";
import {
  notifySettingWritten,
  registerSettingReconciler,
  watchSettingTiers,
  writeSettingTier,
} from "./tiered-settings.ts";

/** The T3 plugin-host seam, as `t3code-pe` serves it: plain JSON, decoded on T3's side. */
export interface T3ProviderInstances {
  read(): Promise<Readonly<Record<string, unknown>>>;
  apply(mutations: readonly unknown[]): Promise<Readonly<Record<string, unknown>>>;
}

// Process-scoped like T3's own plugin hooks: one T3 server mounts one Pe plugin. Routes reach the
// seam here instead of threading it through every app layer; unbound means Pe runs outside T3.
let t3: T3ProviderInstances | undefined;
let lastReconciled: { seam: T3ProviderInstances; signature: string } | undefined;
export function bindT3ProviderInstances(seam: T3ProviderInstances) {
  t3 = seam;
  lastReconciled = undefined;
  return () => {
    if (t3 === seam) {
      t3 = undefined;
      lastReconciled = undefined;
    }
  };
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

export async function readGatewayModels(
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
export function laneModels(models: readonly GatewayModel[], family: ApertureFamily): string[] {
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
export const apertureInstanceId = (gateway: string, family: ApertureFamily) =>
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
 * What T3 must change so its Aperture instances match the reading (or `null` when off/unconfigured):
 * an upsert per family whose instance differs, and (when `remove` permits) a removal per Pe-owned
 * instance the reading no longer derives. Start-up refresh passes `remove: "none"` so a transient
 * empty reading never wipes lanes without a person in the loop; explicit writes, clears, undos, and
 * external edits remove stale lanes. Instances Pe does not own are never named.
 */
export function planAperture(
  gateway: string | null,
  models: readonly GatewayModel[],
  current: Readonly<Record<string, unknown>>,
  options: { remove?: "all" | "other-gateways" | "none" } = {},
) {
  const remove = options.remove ?? "all";
  const desired =
    gateway === null
      ? new Map<string, Record<string, unknown>>()
      : new Map(
          apertureFamilies.flatMap((family) => {
            const ids = laneModels(models, family);
            const id = apertureInstanceId(gateway, family);
            return ids.length
              ? [[id, apertureInstance(gateway, family, ids, current[id])] as const]
              : [];
          }),
        );
  const currentGatewayIds =
    gateway === null
      ? new Set<string>()
      : new Set(apertureFamilies.map((family) => apertureInstanceId(gateway, family)));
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

function gatewayValueOf(json: unknown): unknown {
  return json && typeof json === "object" && "gateway" in json
    ? (json as Record<string, unknown>).gateway
    : undefined;
}

function parseOrigin(value: unknown): string | null {
  const parsed = apertureGatewaySchema.safeParse(value);
  return parsed.success ? parsed.data.replace(/\/$/, "") : null;
}

type SavedGateway = {
  gateway: string | null;
  from: "user" | "firm" | null;
  firmGateway: string | null;
  off: boolean;
  bad: boolean;
};

function resolveSavedGateway(userValue: unknown, firmValue: unknown): SavedGateway {
  const firmGateway = parseOrigin(firmValue);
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

function savedGateway(): SavedGateway {
  return resolveSavedGateway(readGatewayValue("user"), readGatewayValue("firm"));
}

type DiskShas = { readonly userSha: string; readonly firmSha: string };

function readDiskShas(): DiskShas {
  return {
    userSha: readTier("user", "aperture", null).sha256 ?? "",
    firmSha: readTier("firm", "aperture", null).sha256 ?? "",
  };
}

const formatDiskShas = ({ userSha, firmSha }: DiskShas): string => `${userSha}:${firmSha}`;

function diskSignature(): string {
  return formatDiskShas(readDiskShas());
}

/** Revert only Pe-owned `aperture-*` instances mutated between `before` and `after`. */
function compensateOwnedInstances(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
) {
  const ids = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...ids]
    .filter((id) => ownedId.test(id) && canonical(before[id]) !== canonical(after[id]))
    .toSorted()
    .map((instanceId) =>
      before[instanceId] === undefined
        ? { operation: "remove" as const, instanceId }
        : { operation: "upsert" as const, instanceId, instance: before[instanceId] },
    );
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
  status: 400 | 409 | 422 | 502 | 503;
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

type ReconcileCommitResult =
  | { readonly ok: true; readonly sha256?: string | null }
  | { readonly ok: false; readonly status: 409 | 422; readonly message: string };

type RemovePolicy = "all" | "other-gateways" | "none";

type TaggedGatewayReading = {
  readonly gateway: string;
  readonly reading: GatewayReading;
};

type ReconcileApertureOptions = {
  /** Override fetch for probing `GET <gateway>/v1/models` (defaults to `globalThis.fetch`). */
  fetchImpl?: typeof fetch;
  /** Removal policy: `"all"` (default), `"other-gateways"` (same-gateway refresh), or `"none"` (boot). */
  remove?: RemovePolicy | ((savedBefore: SavedGateway) => RemovePolicy);
  /** Pre-fetched reading keyed by gateway origin (never reused for a different gateway). */
  reading?: TaggedGatewayReading;
  /**
   * Optional transactional write: reconciles T3 against `target` first, and runs `commit` inside
   * the aperture lock only after T3 apply succeeds (preserving P26: failed probe or T3 503 writes
   * nothing to `Settings/aperture.json`). If `commit` fails (e.g. concurrent file CAS loss),
   * mutated Pe-owned T3 instances are compensated back to their pre-apply snapshot before returning.
   */
  transaction?: {
    target: SavedGateway;
    commitTier: "user" | "firm";
    expectedTier?: "user" | "firm";
    expectedSha256?: string | null;
    commit: (savedBefore: SavedGateway) => ReconcileCommitResult | null;
  };
};

/**
 * Single idempotent owner that derives live T3 `aperture-*` provider instances from the Aperture
 * gateway config state. Every path (Save, Clear, generic Undo/Redo, external file edit, and boot
 * refresh) converges through this function.
 */
export async function reconcileAperture(
  options: ReconcileApertureOptions = {},
): Promise<ApertureStatus | ApertureRefusal> {
  const { fetchImpl, transaction } = options;
  if (!t3)
    return { refused: true, status: 503, message: "Pe is running outside T3: no T3 settings." };

  let suppliedReading = options.reading;
  for (let pass = 0; pass < 4; pass++) {
    const target = transaction ? transaction.target : savedGateway();
    if (target.bad)
      return {
        refused: true,
        status: 422,
        message: "The saved gateway is not an http(s) origin.",
      };

    const reading =
      target.gateway === null
        ? null
        : suppliedReading && suppliedReading.gateway === target.gateway
          ? suppliedReading.reading
          : await readGatewayModels(target.gateway, fetchImpl);
    if (reading && !reading.ok) return { refused: true, status: 502, message: reading.problem };

    const result = await withApertureLock(
      async (): Promise<ApertureStatus | ApertureRefusal | "reread"> => {
        const seam = t3;
        if (!seam)
          return {
            refused: true,
            status: 503,
            message: "Pe is running outside T3: no T3 settings.",
          };
        const beforeShas = readDiskShas();
        const beforeSignature = formatDiskShas(beforeShas);
        const savedBefore = savedGateway();
        if (transaction) {
          if (
            transaction.expectedTier !== undefined &&
            transaction.expectedSha256 !== undefined &&
            readTier(transaction.expectedTier, "aperture", null).sha256 !==
              transaction.expectedSha256
          ) {
            return {
              refused: true,
              status: 409,
              message: "The Aperture settings file changed while updating. Retry.",
            };
          }
        } else if (
          savedBefore.gateway !== target.gateway ||
          savedBefore.off !== target.off ||
          savedBefore.bad !== target.bad
        ) {
          return "reread";
        }
        const remove =
          typeof options.remove === "function"
            ? options.remove(savedBefore)
            : (options.remove ?? "all");
        let existing: Readonly<Record<string, unknown>>;
        let current: Readonly<Record<string, unknown>>;
        let mutations: ReturnType<typeof planAperture>;
        try {
          existing = await seam.read();
          mutations = planAperture(target.gateway, reading?.ok ? reading.models : [], existing, {
            remove,
          });
          current = mutations.length ? await seam.apply(mutations) : existing;
        } catch (error) {
          return t3Unavailable(error);
        }
        if (transaction) {
          const wrote = transaction.commit(savedBefore);
          if (wrote && !wrote.ok) {
            if (mutations.length) {
              const revert = compensateOwnedInstances(existing, current);
              if (revert.length) await seam.apply(revert).catch(() => {});
            }
            lastReconciled = undefined;
            return { refused: true, status: wrote.status, message: wrote.message };
          }
          const appliedSignature =
            wrote?.ok && wrote.sha256 !== undefined
              ? formatDiskShas({
                  userSha:
                    transaction.commitTier === "user" ? (wrote.sha256 ?? "") : beforeShas.userSha,
                  firmSha:
                    transaction.commitTier === "firm" ? (wrote.sha256 ?? "") : beforeShas.firmSha,
                })
              : beforeSignature;
          lastReconciled = { seam, signature: appliedSignature };
          return statusOf(savedGateway(), reading, current);
        }
        // Stamp only the disk state we actually read and applied; if disk changed concurrently
        // during seam.read()/seam.apply(), loop immediately so the newer edit is never suppressed.
        lastReconciled = { seam, signature: beforeSignature };
        if (diskSignature() !== beforeSignature) return "reread";
        return statusOf(savedGateway(), reading, current);
      },
    );

    if (result !== "reread") return result;
    suppliedReading = undefined;
  }

  return {
    refused: true,
    status: 409,
    message: "Aperture gateway changed repeatedly while reconciling. Try again.",
  };
}

/**
 * Save or clear the Aperture gateway via `PUT /pe/aperture`: validates the request, then delegates
 * provisioning/removal and user-tier commit to the single `reconcileAperture` owner.
 */
export async function saveApertureGateway(
  body: unknown,
  fetchImpl?: typeof fetch,
): Promise<ApertureStatus | ApertureRefusal> {
  const parsed = apertureSaveSchema.safeParse(body);
  if (!parsed.success)
    return { refused: true, status: 400, message: "Enter an http(s) address with no path." };
  if (!t3)
    return { refused: true, status: 503, message: "Pe is running outside T3: no T3 settings." };

  const nextValue: string | false =
    parsed.data.gateway === null ? false : parsed.data.gateway.replace(/\/$/, "");
  const target = resolveSavedGateway(nextValue, readGatewayValue("firm"));

  return reconcileAperture({
    fetchImpl,
    remove:
      nextValue === false
        ? "all"
        : (savedBefore) => (savedBefore.gateway !== target.gateway ? "all" : "other-gateways"),
    transaction: {
      target,
      commitTier: "user",
      commit: (savedBefore) => {
        const user = readTier("user", "aperture", null);
        const userGateway = gatewayValueOf(user.json);
        if (nextValue === false ? userGateway === false : savedBefore.gateway === target.gateway)
          return null;
        const wrote = writeSettingTier(
          {
            owner: "aperture",
            tier: "user",
            path: ["gateway"],
            value: nextValue,
            expectedSha256: user.sha256,
          },
          { managedBy: "PUT /pe/aperture" },
        );
        return wrote.ok
          ? { ok: true, sha256: wrote.sha256 }
          : { ok: false, status: wrote.status === 409 ? 409 : 422, message: wrote.message };
      },
    },
  });
}

const activeApertureWatchers = new Set<() => void>();

// Register the single reconciler on `tiered-settings.ts` so generic Undo/Redo and external file
// edits converge T3 provider instances through `reconcileAperture`.
registerSettingReconciler("aperture", async (context) => {
  if (context.source === "external" && context.tier === "firm") {
    for (const refreshWatch of activeApertureWatchers) refreshWatch();
  }
  if (!t3) {
    const wrote = context.commit?.();
    return { ok: true, wrote };
  }
  if (context.source === "external") {
    if (
      lastReconciled &&
      lastReconciled.seam === t3 &&
      lastReconciled.signature === diskSignature()
    )
      return { ok: true };
    const result = await reconcileAperture({ remove: "all" });
    if ("refused" in result) return { ok: false, message: result.message };
    notifySettingWritten();
    return { ok: true };
  }
  if (context.commit) {
    const proposedGateway = gatewayValueOf(context.proposedJson);
    const target = resolveSavedGateway(
      context.tier === "user" ? proposedGateway : readGatewayValue("user"),
      context.tier === "firm" ? proposedGateway : readGatewayValue("firm"),
    );
    let committed: HomeWrite | undefined;
    const result = await reconcileAperture({
      remove: "all",
      transaction: {
        target,
        commitTier: context.tier === "firm" ? "firm" : "user",
        expectedTier: context.tier === "project" ? undefined : context.tier,
        expectedSha256: context.expectedSha256,
        commit: () => {
          committed = context.commit!();
          return committed.ok
            ? { ok: true, sha256: committed.sha256 }
            : {
                ok: false,
                status: 409,
                message: "The Aperture settings file changed while undoing. Re-read the Timeline.",
              };
        },
      },
    });
    if ("refused" in result) return { ok: false, message: result.message };
    return { ok: true, wrote: committed };
  }
  const result = await reconcileAperture({ remove: "all" });
  return "refused" in result ? { ok: false, message: result.message } : { ok: true };
});

/**
 * Watch every tier `savedGateway()` reads (`user` and `firm` `Settings/aperture.json`) so external
 * edits converge T3 provider instances through the registered Aperture reconciler even before
 * Settings is opened.
 */
export function watchApertureSettings(): () => void {
  const watcher = watchSettingTiers(() => {}, { includeFirm: true });
  const refreshWatch = () => {
    watcher.read("aperture");
  };
  refreshWatch();
  activeApertureWatchers.add(refreshWatch);
  return () => {
    activeApertureWatchers.delete(refreshWatch);
    watcher.close();
  };
}

/**
 * On plugin start: bring T3 in line with the saved gateway (a firm default provisions without a
 * click). T3's settings come up after the plugin loads, so a not-ready seam is retried briefly.
 * Boot refresh only upserts and never removes, and keys any cached reading by gateway identity so a
 * newer save in the boot window is never overwritten by an earlier gateway's models.
 */
export async function refreshApertureOnStart(log: (line: string) => void) {
  let cached: { gateway: string; reading: Extract<GatewayReading, { ok: true }> } | null = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const { gateway } = savedGateway();
    if (!gateway || !t3) return;
    if (!cached || cached.gateway !== gateway) {
      const reading = await readGatewayModels(gateway);
      if (!reading.ok) return log(`aperture: ${gateway} unreachable at start: ${reading.problem}`);
      cached = { gateway, reading };
    }
    const result = await reconcileAperture({
      remove: "none",
      reading: cached,
    });
    if (!("refused" in result)) {
      log(`aperture: reconciled ${result.lanes.length} lane(s) for ${result.gateway ?? "none"}`);
      return;
    }
    if (result.status !== 503) {
      log(`aperture: start reconcile stopped (${result.status}): ${result.message}`);
      return;
    }
    if (attempt + 1 < 30) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  log("aperture: T3 settings never became ready; lanes left as they were");
}
