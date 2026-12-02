import { readCredential, releaseCredential } from "@pe/host-contracts/credential-read";
import { LaneIdentity } from "@pe/agent-contracts/pea-session";
import { join } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema, Stream } from "effect";
import { z } from "zod";
import {
  keyForRole,
  minimumInferenceKeyLength,
  sharedKeysAsync,
} from "@pe/host-contracts/shared-keys";
import { firmHome } from "@pe/host-contracts/product-paths";
import { read, stateKind, stateValue, type StateRoot } from "@pe/host-contracts/kinds";
import { codexLaneArgs, laneKeyName } from "../t3-provider-homes.ts";
import { isKeyedSetup, type LaneRoute } from "./lanes.ts";
import { safeKeyFingerprint, unknownEvidence, type SavedSetupEvidence } from "./diagnostic.ts";
import { gatewayHostForAudit, projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import type { openKeyFingerprint } from "./inference-secrets.ts";
import { providerSettings } from "./provider-setup.ts";

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);
const asObject = (value: unknown) => Option.getOrUndefined(decodeObject(value)) ?? {};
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
        const firmRoot = firmHome().root;
        const keys = yield* Effect.promise((signal) => sharedKeysAsync(machine, firmRoot, signal));
        const current = keyForRole(
          keys,
          engine === "codex" ? "openai.api-key" : "anthropic.api-key",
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
        Effect.timeout("2 seconds"),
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
