import type { Lane, LaneIdentity } from "@pe/agent-contracts/pea-session";
import { Option, Schema } from "effect";
import { keyForRole, type sharedKeysAsync } from "@pe/host-contracts/shared-keys";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { laneKeyName } from "../t3-provider-homes.ts";
import type { GatewayReading } from "./gateway-models.ts";
import { laneRoute, type LaneRoute } from "./lanes.ts";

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
  privateHomes,
  sharedKeys,
  personal,
  providerInstances,
  knownFirmSetups,
  diagnosticSecrets,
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
  privateHomes: readonly string[];
  sharedKeys: Awaited<ReturnType<typeof sharedKeysAsync>>;
  personal: Partial<Record<Lane["engine"], string>>;
  providerInstances: Readonly<Record<string, Schema.JsonObject>>;
  knownFirmSetups: ReadonlyMap<string, LaneIdentity>;
  diagnosticSecrets: Set<string>;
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
        const entry = laneRoute(kind, { gateway, credential });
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
  const firmKeys = new Map<string, string>();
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
        value ? sha256Hex(JSON.stringify([firmRoot, value])) : undefined,
      );
      if (value) {
        firmKeys.set(entry.instanceId, value);
        diagnosticSecrets.add(value);
      }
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
  return { wanted, firmKeys, gatewayChanged };
}
