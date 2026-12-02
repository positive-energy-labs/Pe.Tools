import type { T3SettingsClient } from "./agent-settings.ts";
import { gatewayModelConfig } from "./gateway-models.ts";
import { readCredential, releaseCredential } from "@pe/host-contracts/credential-read";
import { LaneChoice, LaneIdentity } from "@pe/agent-contracts/pea-session";
import { join } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema, Stream } from "effect";
import { z } from "zod";
import { minimumInferenceKeyLength, resolveKey } from "@pe/host-contracts/shared-keys";
import { read, stateKind, stateValue, updateState, type StateRoot } from "@pe/host-contracts/kinds";
import { gatewayOverrideKind, normalizeGateway, readGatewaySettings } from "./gateway-settings.ts";
import { codexLaneArgs, laneKeyName } from "../t3-provider-homes.ts";
import { isKeyedSetup, PersonalRevision, type LaneRoute } from "./lanes.ts";
import { AgentSettingsRefusal } from "./agent-settings-fields.ts";
import { safeKeyFingerprint, unknownEvidence, type SavedSetupEvidence } from "./diagnostic.ts";
import { gatewayHostForAudit, projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import type { openKeyFingerprint } from "./inference-secrets.ts";

export const providerSettings = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
  projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});

export const defaultLaneKind = stateKind({
  schema: z.custom<LaneChoice>(Schema.is(LaneChoice)),
  place: () => "Default for new chats",
  segments: () => ["agent-default-lane.json"],
});

export class InferencePolicyFailure extends Schema.TaggedError<InferencePolicyFailure>()(
  "InferencePolicyFailure",
  { operation: Schema.Literals(["read", "write"]) },
) {}

export const inferencePolicy = (machine: StateRoot) => ({
  gateway: () =>
    Effect.try({
      try: () => readGatewaySettings(machine),
      catch: () => new InferencePolicyFailure({ operation: "read" }),
    }),
  setGateway: Effect.fn("InferencePolicy.setGateway")(function* (input: string) {
    const value = input.trim();
    const gateway = value === "direct" || value === "" ? value : normalizeGateway(value);
    if (gateway === undefined) return yield* new AgentSettingsRefusal({ problem: "invalid-field" });
    yield* Effect.try({
      try: () => updateState(gatewayOverrideKind.in(machine), () => ({ gateway })),
      catch: () => new InferencePolicyFailure({ operation: "write" }),
    });
  }),
});

export const personalLanesKind = stateKind({
  schema: z.object({
    codex: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
    claude: z
      .string()
      .uuid()
      .transform((value) => PersonalRevision.make(value))
      .optional(),
  }),
  place: () => "Personal inference key references",
  segments: () => ["agent-personal-lanes.json"],
  onInvalid: "keep",
});

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
export const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
export const managedInstance = (id: string) => isKeyedSetup(id) || /^pea-[a-f0-9]{60}$/.test(id);
const maxIdentityBytes = 4 * 1024 * 1024;
export const usesSeed = ({ pays, via }: LaneIdentity) =>
  pays === "firm-key" || via.kind === "gateway";
// History labels were presentation strings. Keep a compatible identity while projecting its
// address at the same boundary as a live lane. Files with an incompatible identity are skipped.
const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...LaneIdentity.fields,
      via: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("direct") }),
        Schema.Struct({ kind: Schema.Literal("gateway"), name: Schema.NonEmptyString }),
      ]),
    }),
  ),
);
export const identityKind = stateKind<LaneIdentity, [string]>({
  schema: z.custom<LaneIdentity>(Schema.is(LaneIdentity)),
  place: () => "Chat engine history",
  segments: (id: string) => ["t3", "provider-identities", id],
});
export const instanceEnvironment = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.optionalKey(Schema.String),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const fingerprintReceipt = z.strictObject({
  setupId: z.string(),
  seedId: z.string(),
  digest: z.string(),
});
export const fingerprintKind = stateKind<z.infer<typeof fingerprintReceipt>, [string]>({
  schema: fingerprintReceipt,
  onInvalid: "keep",
  place: () => "Inference key fingerprint",
  segments: (engine: string) => ["secrets", `inference-${engine}-personal-key.json`],
});

export const loadInferenceHistory = Effect.fn("InferencePolicy.loadHistory")(function* (
  identityRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const history = yield* Effect.forEach(
    (yield* fs
      .readDirectory(identityRoot)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])))).filter(
      managedInstance,
    ),
    (id) =>
      Effect.gen(function* () {
        const path = join(identityRoot, id);
        const info = yield* fs.stat(path);
        if (info.type !== "File" || info.size > BigInt(maxIdentityBytes)) return;
        // Bound the read even if the file grows after stat.
        const bytes = Buffer.concat(
          yield* Stream.runCollect(fs.stream(path, { bytesToRead: maxIdentityBytes + 1 })),
        );
        if (bytes.length > maxIdentityBytes) return;
        const identity = yield* decodeIdentity(bytes.toString("utf8"));
        if (identity.id !== id) return;
        return identity.via.kind === "gateway"
          ? {
              ...identity,
              via: { kind: "gateway" as const, name: projectGatewayOrigin(identity.via.name) },
            }
          : { ...identity, via: identity.via };
      }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  return history.filter((identity) => identity !== undefined);
});

export function makeInferenceEvidence(
  machine: StateRoot,
  baseDir: string,
  fs: FileSystem.FileSystem,
  diagnosticSecrets: ReadonlySet<string>,
  getFingerprint: () => Effect.Success<ReturnType<typeof openKeyFingerprint>> | undefined,
) {
  const savedSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(providerSettings));
  const savedKey = (instanceId: string, name: string) => {
    // The pinned T3 saves sensitive environment values outside its Settings document.
    const slot = `provider-env-${Buffer.from(instanceId).toString("base64url")}-${Buffer.from(name).toString("base64url")}.bin`;
    return fs.readFileString(join(baseDir, "userdata", "secrets", slot));
  };
  const keyFingerprint = Effect.fn("InferencePolicy.readKeyFingerprint")(
    function* (entry: LaneRoute, environment: unknown) {
      const {
        lane: { engine, pays },
        instanceId,
      } = entry;
      const fingerprint = getFingerprint();
      if (!fingerprint || (pays !== "firm-key" && pays !== "personal-key")) return;
      const name = laneKeyName[engine];
      const rows = Option.getOrUndefined(instanceEnvironment(environment))?.filter(
        (row) => row.name.toUpperCase() === name,
      );
      const row = rows?.length === 1 ? rows[0] : undefined;
      if (row?.name !== name || !row.valueRedacted || row.value) return;
      if (!(yield* fingerprint.isCurrent)) return;
      const raw = yield* savedKey(instanceId, name);
      if (raw.length < minimumInferenceKeyLength) return;
      const slot = `provider:evidence:${instanceId}:${name}`;
      const key = readCredential(slot, () => raw);
      let digest: ReturnType<typeof fingerprint.digest>;
      try {
        digest = fingerprint.digest(key);
      } finally {
        releaseCredential(slot, key);
      }
      if (pays === "firm-key") {
        const current = resolveKey(
          undefined,
          engine === "codex" ? "openai.api-key" : "anthropic.api-key",
          machine,
        );
        if ("value" in current && fingerprint.digest(current.value) === digest)
          return digest.slice(0, 16);
        return;
      }
      const receipt = stateValue(read(fingerprintKind.in(machine, engine)));
      if (
        receipt?.setupId === instanceId &&
        receipt.seedId === fingerprint.seedId &&
        receipt.digest === digest
      )
        return digest.slice(0, 16);
    },
    (effect) =>
      effect.pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.catchDefect(() => Effect.succeed(undefined)),
      ),
  );
  const savedSetupEvidence = (entry: LaneRoute) =>
    fs.readFileString(join(baseDir, "userdata", "settings.json")).pipe(
      Effect.flatMap(savedSettings),
      Effect.flatMap(({ providerInstances }) =>
        Effect.gen(function* (): Effect.fn.Return<SavedSetupEvidence> {
          const saved = providerInstances[entry.instanceId];
          if (!saved) return unknownEvidence;
          const observedAt = yield* Clock.currentTimeMillis;
          const { lane, route } = entry;
          const env = Option.getOrUndefined(instanceEnvironment(saved?.environment)) ?? [];
          const setting = (name: string, value: string) =>
            env.filter((row) => row.name.toUpperCase() === name).length === 1 &&
            env.some((row) => row.name === name && row.value === value);
          const endpointWritten =
            lane.engine === "codex"
              ? Boolean(route.gateway || lane.pays !== "subscription") &&
                asObject(saved?.config).launchArgs === codexLaneArgs(route)
              : !!route.gateway && setting("ANTHROPIC_BASE_URL", route.gateway);
          const fingerprint = safeKeyFingerprint(yield* keyFingerprint(entry, saved.environment));
          const configuredGatewayAuth =
            lane.engine === "codex"
              ? endpointWritten && !env.some((row) => row.name.toUpperCase() === "OPENAI_API_KEY")
              : setting("ANTHROPIC_AUTH_TOKEN", "x");
          return {
            source: "saved-settings",
            observedAt,
            destination: endpointWritten
              ? route.gateway
                ? {
                    source: "host-configured",
                    kind: "gateway",
                    host: gatewayHostForAudit(new URL(route.gateway), diagnosticSecrets),
                    payer: "gateway-decides",
                  }
                : { source: "host-configured", kind: "direct" }
              : unknownEvidence,
            credential:
              fingerprint !== "unknown"
                ? { source: "host-configured", kind: laneKeyName[lane.engine], fingerprint }
                : route.credential === "gateway-key" && configuredGatewayAuth
                  ? {
                      source: "host-configured",
                      kind: lane.engine === "codex" ? "no-api-key" : "gateway-placeholder",
                    }
                  : unknownEvidence,
          };
        }),
      ),
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => unknownEvidence),
      Effect.catchDefect(() => Effect.succeed(unknownEvidence)),
    );
  return { keyFingerprint, savedKey, savedSetupEvidence };
}

export function inferenceProviderConfig(
  entry: LaneRoute,
  saved: Schema.Json | undefined,
  homes: {
    codexHome: string;
    binaryPath: string;
    claudeHome: string;
    claudeLaunchArgs: (gateway: string) => string;
  },
) {
  const { lane, route } = entry;
  const { codexHome, binaryPath, claudeHome } = homes;
  const isCodex = lane.engine === "codex";
  return gatewayModelConfig(
    {
      ...asObject(saved),
      ...(isCodex
        ? {
            setupMode: "existing",
            homePath: codexHome,
            binaryPath,
            launchArgs: codexLaneArgs(route),
          }
        : { homePath: claudeHome, launchArgs: homes.claudeLaunchArgs(route.gateway) }),
    },
    entry.gatewayRoute,
    entry.reading,
  );
}

export function inferenceProviderEnvironment(entry: LaneRoute, sqliteHome: string) {
  const { lane, route } = entry;
  const isCodex = lane.engine === "codex";
  return {
    ...(isCodex ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
    ...(!isCodex && route.gateway ? { ANTHROPIC_BASE_URL: route.gateway } : {}),
    ...(!isCodex && lane.pays === "gateway-key"
      ? {
          ANTHROPIC_AUTH_TOKEN: "x",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        }
      : {}),
  };
}

// The pin evaluates per-project settings after the global instance switch. Pe owns both.
export const disableUnmanaged = Effect.fn("InferencePolicy.disableUnmanaged")(function* (
  settings: T3SettingsClient,
  providerInstances: typeof providerSettings.Type.providerInstances,
  projectSettingsOverrides: typeof providerSettings.Type.projectSettingsOverrides,
  accepted: ReadonlySet<string>,
) {
  for (const [id, instance] of Object.entries<Schema.JsonObject>({
    codex: { driver: "codex" },
    claudeAgent: { driver: "claudeAgent" },
    ...providerInstances,
  })) {
    if (!accepted.has(id) && instance.enabled !== false && typeof instance.driver === "string")
      yield* settings.updateSettings({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: id,
          instance: { ...instance, driver: instance.driver, enabled: false },
        },
      });
  }
  const disabledOverrides = Object.fromEntries(
    Object.entries(projectSettingsOverrides ?? {}).flatMap(([projectId, project]) => {
      const overrides = asObject(project.providerInstances);
      const disabled = Object.entries(overrides).flatMap(([id, value]) => {
        const override = asObject(value);
        return !accepted.has(id) && override.enabled === true
          ? [[id, { ...override, enabled: false }]]
          : [];
      });
      return disabled.length
        ? [
            [
              projectId,
              {
                ...project,
                providerInstances: { ...overrides, ...Object.fromEntries(disabled) },
              },
            ],
          ]
        : [];
    }),
  );
  if (Object.keys(disabledOverrides).length)
    yield* settings.updateSettings({
      patch: { projectSettingsOverrides: disabledOverrides },
    });
});
