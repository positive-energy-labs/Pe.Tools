import type { Lane, LaneIdentity } from "@pe/agent-contracts/pea-session";
import { Option, Schema } from "effect";
import { keyForRole, type sharedKeysAsync } from "@pe/host-contracts/shared-keys";
import type { Secret } from "@pe/host-contracts/credential-read";
import type { inferenceDerivations } from "./inference-secrets.ts";
import { laneKeyName } from "../t3-provider-homes.ts";
import type { GatewayReading } from "./gateway-models.ts";
import { blockedGatewayLane, laneRoute, type LaneRoute, type PersonalRevision } from "./lanes.ts";
import { usesSeed } from "./inference-evidence.ts";

const instanceEnvironment = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.optionalKey(Schema.String),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

const engines = ["codex", "claude"] as const;
const direct = (engine: Lane["engine"]) =>
  laneRoute(engine, { gateway: "", credential: "subscription" });

export function planProviderSetups({
  override,
  firm,
  firmRoot,
  readings,
  gatewayCatalogs,
  prior,
  history,
  privateHomes,
  sharedKeys,
  personal,
  providerInstances,
  knownFirmSetups,
  seed,
  codexHome,
  claudeHome,
}: {
  override: string;
  firm: string;
  firmRoot: string | null;
  readings: readonly (GatewayReading | undefined)[];
  gatewayCatalogs: Map<
    string,
    { current: GatewayReading | undefined; lastGood: GatewayReading | undefined }
  >;
  prior: readonly LaneRoute[];
  history: readonly LaneIdentity[];
  privateHomes: readonly string[];
  sharedKeys: Awaited<ReturnType<typeof sharedKeysAsync>>;
  personal: Partial<Record<Lane["engine"], PersonalRevision>>;
  providerInstances: Readonly<Record<string, Schema.JsonObject>>;
  knownFirmSetups: ReadonlyMap<string, LaneIdentity>;
  seed: ReturnType<typeof inferenceDerivations> | undefined;
  codexHome: string;
  claudeHome: string;
}) {
  const preferred = override === "direct" ? "" : override || firm;
  const gateways = [...new Set([preferred, firm].filter(Boolean))];
  for (const address of gatewayCatalogs.keys()) {
    if (!gateways.includes(address)) gatewayCatalogs.delete(address);
  }
  let gatewayChanged = false;
  const gatewayLanes = gateways.flatMap((gateway, index) => {
    const reading = readings[index];
    const previous = gatewayCatalogs.get(gateway);
    const known = reading ?? previous?.lastGood;
    if (reading !== previous?.current) {
      gatewayChanged ||= JSON.stringify(reading) !== JSON.stringify(previous?.current);
      gatewayCatalogs.set(gateway, { current: reading, lastGood: known });
    }
    return engines.flatMap((kind) =>
      (["subscription", "gateway-key"] as const).flatMap((credential) => {
        const route = { gateway, credential };
        const entry = seed
          ? {
              ...laneRoute(kind, route, seed.gatewaySetup(kind, credential, gateway)),
              gatewayRef: seed.gatewayReference(gateway),
            }
          : blockedGatewayLane(kind, route);
        return known?.models.some(
          (row) =>
            row.endpoints?.includes(entry.gatewayRoute?.endpoint ?? "") &&
            row.requiresClientAuth === (credential === "subscription"),
        )
          ? [entry]
          : [];
      }),
    );
  });
  const firmKeys = new Map<string, Secret>();
  const wanted = [
    ...gatewayLanes.filter(
      ({ route }) => route.gateway === preferred && route.credential === "subscription",
    ),
    ...engines.map(direct),
    ...engines.map((kind) => {
      const entry = laneRoute(kind, { gateway: "", credential: "personal-key" }, personal[kind]);
      const env = Option.getOrUndefined(
        instanceEnvironment(providerInstances[entry.instanceId]?.environment),
      );
      return env?.some(
        ({ name, value, valueRedacted }) => name === laneKeyName[kind] && (value || valueRedacted),
      )
        ? entry
        : laneRoute(kind, { gateway: "", credential: "personal-key" });
    }),
    ...gatewayLanes.filter(
      ({ route }) => route.gateway === preferred && route.credential === "gateway-key",
    ),
    ...engines.flatMap((kind) => {
      const key = keyForRole(sharedKeys, kind === "codex" ? "openai.api-key" : "anthropic.api-key");
      if ("refused" in key && key.refused !== "no-shared-key") {
        const retained = [...knownFirmSetups.values()].filter(
          (lane) =>
            lane.engine === kind &&
            (Object.hasOwn(providerInstances, lane.id) || privateHomes.includes(lane.id)) &&
            !prior.some((entry) => entry.instanceId === lane.id && entry.missingKey) &&
            lane.id !== laneRoute(kind, { gateway: "", credential: "firm-key" }).instanceId,
        );
        if (retained.length || key.refused === "keys-unreadable") {
          const empty = laneRoute(kind, { gateway: "", credential: "firm-key" });
          return retained.length
            ? retained.map((lane) => ({
                ...empty,
                lane,
                instanceId: lane.id,
                missingKey: false,
                firmKeyUnreadable: true as const,
              }))
            : [{ ...empty, firmKeyUnreadable: true as const }];
        }
      }
      const value = "value" in key ? key.value : undefined;
      const entry = laneRoute(
        kind,
        { gateway: "", credential: "firm-key" },
        value && seed && firmRoot ? seed.firmSetup(kind, firmRoot, value) : undefined,
      );
      if (!seed) return [{ ...entry, unavailable: "saved-secret-unreadable" as const }];
      if (value) firmKeys.set(entry.instanceId, value);
      return [entry];
    }),
    ...gatewayLanes.filter(({ route }) => route.gateway !== preferred),
  ].map((entry) =>
    entry.lane.pays === "subscription"
      ? {
          ...entry,
          subscriptionHome: entry.lane.engine === "codex" ? codexHome : claudeHome,
        }
      : entry,
  );
  if (!seed) {
    // The seed being unavailable does not change the address of an existing setup.
    const existing = new Map(history.map((identity) => [identity.id, identity]));
    for (const { lane } of prior) existing.set(lane.id, lane);
    const kept = [...existing.values()].filter(
      (lane) =>
        usesSeed(lane) &&
        (Object.hasOwn(providerInstances, lane.id) ||
          prior.some(({ instanceId }) => instanceId === lane.id)),
    );
    const keepIds = new Set(kept.map(({ id }) => id));
    for (const identity of kept) {
      const placeholder = wanted.findIndex(
        ({ lane }) =>
          lane.engine === identity.engine && lane.pays === "firm-key" && !keepIds.has(lane.id),
      );
      if (identity.pays === "firm-key" && placeholder !== -1) wanted.splice(placeholder, 1);
      const previous = prior.find(({ instanceId }) => instanceId === identity.id);
      const fallback =
        identity.via.kind === "gateway"
          ? blockedGatewayLane(identity.engine, {
              gateway: preferred || firm || "https://unavailable.invalid",
              credential: identity.pays === "gateway-key" ? "gateway-key" : "subscription",
            })
          : laneRoute(identity.engine, { gateway: "", credential: "firm-key" });
      const blocked = {
        ...(previous ?? fallback),
        instanceId: identity.id,
        lane: identity,
        unavailable: "saved-secret-unreadable" as const,
      };
      const index = wanted.findIndex(({ instanceId }) => instanceId === identity.id);
      if (index === -1) wanted.push(blocked);
      else wanted[index] = blocked;
    }
  }
  return { wanted, firmKeys, gatewayChanged };
}
