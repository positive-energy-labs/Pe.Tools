import { Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import {
  LaneId,
  type Lane,
  type LaneNeed,
  type Model,
  type ModelTrait,
} from "@pe/agent-contracts/pea-session";
import type { InferenceRoute } from "../t3-provider-homes.ts";
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import type { SecretDigest } from "./inference-secrets.ts";
import {
  gatewayModelMatch,
  type GatewayReading,
  type GatewayModelRoute,
} from "./gateway-models.ts";
import type { ProviderModel, Providers, TurnItem } from "./wire.ts";

type Needs = Extract<Lane["state"], { is: "needs" }>;
const need = (why: LaneNeed): Needs => ({ is: "needs", why });
export type LaneResult = { model: Model } | Needs;
export type ProviderReport = (typeof Providers.Type)[number];

export type EngineInstallation =
  | { state: "missing" | "checking" | "unchecked" }
  | { state: "installed"; version?: string };
export type SubscriptionAccount = ProviderReport["auth"];
export const accountNeedsSignIn = (account: SubscriptionAccount) =>
  account?.status === "unauthenticated" ||
  ["apiKey", "bedrock", "amazonBedrock", "customEndpoint"].includes(account?.type ?? "");
export type LaneRoute = {
  instanceId: LaneId;
  setupInstanceId: LaneId;
  lane: Omit<Lane, "state">;
  /** The engine's own name for this instance (T3's provider list); people read `laneTitle`. */
  displayName: string;
  route: InferenceRoute;
  gatewayRoute?: GatewayModelRoute;
  reading?: GatewayReading;
  missingKey: boolean;
  unavailable?: "saved-secret-unreadable" | "saved-key-unreadable";
  gatewayRef?: string;
  firmKeyUnreadable?: true;
  subscriptionHome?: string;
};
export type AppliedLanes = readonly LaneRoute[];
export const isKeyedSetup = (id: string) => /^pea-k[a-f0-9]{59}$/.test(id);
export const PersonalRevision = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("PersonalRevision"),
);
export type PersonalRevision = typeof PersonalRevision.Type;
const isPersonalRevision = Schema.is(PersonalRevision);
export const randomPersonalRevision = () => PersonalRevision.make(randomUUID());

export function subscriptionSource(entry: LaneRoute, routes: AppliedLanes) {
  if (entry.lane.pays !== "subscription") return undefined;
  if (entry.subscriptionHome === undefined) return entry.setupInstanceId;
  return routes.find(
    (route) =>
      route.lane.pays === "subscription" &&
      route.lane.engine === entry.lane.engine &&
      route.subscriptionHome === entry.subscriptionHome &&
      route.lane.via.kind === "direct",
  )?.instanceId;
}

// The old hash is retained only for direct public slots and validated random personal UUIDs.
const directInstanceId = (
  engine: Lane["engine"],
  payer: "subscription" | "firm-key" | "personal-key" | "gateway-key",
  revision?: PersonalRevision,
  blockedGateway = false,
) =>
  LaneId.make(
    // T3 provider instance slugs have a 64-character limit.
    `pea-${createHash("sha256")
      .update(JSON.stringify([engine, payer, blockedGateway ? "blocked-gateway" : "", revision]))
      .digest("hex")
      .slice(0, 60)}`,
  );

const keyedInstanceId = (revision: SecretDigest) => LaneId.make(`pea-k${revision.slice(0, 59)}`);

export function laneRoute(
  engine: Lane["engine"],
  route: Extract<InferenceRoute, { gateway: "" }>,
): LaneRoute;
export function laneRoute(
  engine: Lane["engine"],
  route: { gateway: string; credential: "subscription" | "gateway-key" },
  revision: SecretDigest,
): LaneRoute;
export function laneRoute(
  engine: Lane["engine"],
  route: { gateway: ""; credential: "firm-key" },
  keyRevision: SecretDigest | undefined,
): LaneRoute;
export function laneRoute(
  engine: Lane["engine"],
  route: { gateway: ""; credential: "personal-key" },
  keyRevision: PersonalRevision | undefined,
): LaneRoute;
export function laneRoute(
  engine: Lane["engine"],
  route: InferenceRoute,
  keyRevision?: SecretDigest | PersonalRevision,
): LaneRoute {
  return makeLaneRoute(engine, route, keyRevision);
}

export const blockedGatewayLane = (
  engine: Lane["engine"],
  route: { gateway: string; credential: "subscription" | "gateway-key" },
): LaneRoute => ({ ...makeLaneRoute(engine, route), unavailable: "saved-secret-unreadable" });

function makeLaneRoute(
  engine: Lane["engine"],
  route: InferenceRoute,
  keyRevision?: SecretDigest | PersonalRevision,
): LaneRoute {
  const { gateway, credential: pays } = route;
  const via = gateway
    ? { kind: "gateway" as const, name: projectGatewayOrigin(gateway) }
    : { kind: "direct" as const };
  const name = engine === "codex" ? "Codex" : "Claude";
  const payer = {
    subscription: "Subscription",
    "personal-key": "Your API key",
    "gateway-key": "Gateway key",
    "firm-key": "Firm key",
  }[pays];
  const personal = isPersonalRevision(keyRevision);
  const id =
    keyRevision && !personal && (gateway || pays === "firm-key")
      ? keyedInstanceId(keyRevision)
      : directInstanceId(engine, pays, personal ? keyRevision : undefined, !!gateway);
  return {
    instanceId: id,
    setupInstanceId: directInstanceId(engine, "subscription"),
    route,
    missingKey: (pays === "personal-key" || pays === "firm-key") && !keyRevision,
    ...(gateway && (pays === "subscription" || pays === "gateway-key")
      ? {
          gatewayRoute: {
            endpoint: engine === "codex" ? "/v1/responses" : "/v1/messages",
            credential: pays,
          },
        }
      : {}),
    displayName: `${name} · ${payer}, ${via.kind === "gateway" ? `via ${via.name}` : "direct"}`,
    lane: { id, engine, pays, via },
  };
}

function modelTrait(
  descriptor: NonNullable<
    NonNullable<typeof ProviderModel.Type.capabilities>["optionDescriptors"]
  >[number],
): ModelTrait {
  const { id, label } = descriptor;
  if (descriptor.type === "boolean")
    return { id, label, kind: "boolean", defaultValue: descriptor.currentValue ?? false };
  const defaultValue =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  return {
    id,
    label,
    kind: "select",
    choices: descriptor.options.map(({ id, label }) => ({ id, label })),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

export function laneState(
  { lane, gatewayRoute, reading, missingKey, firmKeyUnreadable, unavailable }: LaneRoute,
  provider: ProviderReport | undefined,
  result: LaneResult | undefined,
  subscription: ProviderReport | undefined,
  installation: EngineInstallation,
  probe: "pending" | "settled" | "failed" = "settled",
  subscriptionPending = false,
): Lane["state"] {
  if (unavailable) return need(unavailable);
  if (firmKeyUnreadable) return need("firm-key-unreadable");
  if (missingKey) return need("key-missing");
  if (provider?.enabled === false) return { is: "off" };
  if (installation.state === "checking" || probe === "pending") return { is: "checking" };
  if (installation.state === "missing") return need("not-installed");
  if (
    installation.state === "unchecked" ||
    probe === "failed" ||
    !provider ||
    awaitingProviderProbe(provider)
  )
    return need("could-not-check");
  const account = (gatewayRoute ? subscription : provider)?.auth;
  if (lane.pays === "subscription" && accountNeedsSignIn(account)) return need("not-signed-in");
  if (lane.pays === "subscription" && gatewayRoute && account?.status !== "authenticated")
    return subscriptionPending ? { is: "checking" } : need("subscription-unconfirmed");
  const gatewayMatch = gatewayRoute ? gatewayModelMatch(gatewayRoute, reading) : undefined;
  if (typeof gatewayMatch === "string") return need(gatewayMatch);
  if (result && "is" in result) return result;

  const models = (provider?.models ?? []).map(({ slug, name, capabilities }): Model => {
    const traits = capabilities?.optionDescriptors?.map(modelTrait);
    return { model: slug, label: name, ...(traits?.length ? { traits } : {}) };
  });
  const ready = ([first, ...rest]: readonly Model[]): Lane["state"] | undefined =>
    first ? { is: "ready", models: [first, ...rest] } : undefined;
  if (result && (!gatewayMatch || gatewayMatch.has(result.model.model))) {
    const confirmed = models.find(({ model }) => model === result.model.model) ?? result.model;
    return {
      is: "ready",
      models: [
        confirmed,
        ...models.filter(
          ({ model }) => model !== confirmed.model && (!gatewayMatch || gatewayMatch.has(model)),
        ),
      ],
    };
  }
  if (gatewayMatch)
    return ready(models.filter(({ model }) => gatewayMatch.has(model))) ?? need("gateway-no-model");
  if (provider.auth?.status === "unauthenticated") return need("key-refused");

  if (
    provider.availability === "unavailable" ||
    (lane.pays === "subscription" && provider.auth?.status === "unknown")
  )
    return need("unavailable");
  return ready(models) ?? need("unavailable");
}

export const awaitingProviderProbe = (provider: (typeof Providers.Type)[number]) =>
  provider.message?.endsWith("provider status has not been checked in this session yet.") === true;

/**
 * The one reading of "the payer is out of credit" at the start of engine text.
 * ponytail: only the wording observed from a real engine (Claude, 0.7.34 field export). The
 * transcript hides a frame that matches, so every guessed wording is an ordinary reply it could
 * swallow. Add a wording when a real engine is seen to send it.
 */
export const creditRefusal = /^(?:API Error:\s*(?:\d{3}\b[:\s]*)?)?Credit balance is too low\b/i;

export function refusedLane(
  lane: LaneRoute,
  detail: NonNullable<typeof TurnItem.Type.failure>,
): Needs | undefined {
  const what = detail.message.trim();
  if (!what) return;
  const code = detail.code?.toLowerCase();
  const wrappedHttp = code === "httpconnectionfailed" || code === "responsetoomanyfailedattempts";
  // Codex folds quota exhaustion and subscription limits into usageLimitExceeded.
  // The terminal message is the remaining distinction at the pinned T3 boundary.
  const exhaustedQuota =
    lane.lane.engine === "codex" &&
    code === "usagelimitexceeded" &&
    what === "Quota exceeded. Check your plan and billing details.";
  if (
    detail.retryable ||
    (detail.class === "usage_limit" && !exhaustedQuota) ||
    detail.class === "validation_error"
  )
    return;
  const generic =
    !code || code === "other" || code === "api_error" || code === "error_during_execution";
  const program = lane.lane.engine;
  const missing = new RegExp(
    String.raw`^(?:Error: )?spawn (?:.*[/\\])?${program}(?:\.exe)? ENOENT\b`,
    "i",
  );
  if ((generic || code === "queued_start_failed" || code === "enoent") && missing.test(what))
    return need("did-not-start");

  const status =
    /^api_error_(\d{3})$/.exec(code ?? "")?.[1] ??
    (generic || wrappedHttp
      ? /^(?:unexpected status|API Error:)\s*(\d{3})\b/i.exec(what)?.[1]
      : undefined);
  const credit =
    status === "402" ||
    exhaustedQuota ||
    (lane.lane.engine === "claude" && status === "400" && creditRefusal.test(what)) ||
    (generic && !status && creditRefusal.test(what));
  const auth =
    status === "401" ||
    code === "authentication_error" ||
    code === "invalid_api_key" ||
    code === "unauthorized" ||
    (generic &&
      !status &&
      /^(?:API Error:\s*)?(?:Not logged in|Signed out|Sign[ -]in required|Authentication failed|(?:Invalid|Incorrect) (?:API[ -]?)?key|Invalid bearer)\b/i.test(
        what,
      ));
  if (exhaustedQuota) return need("quota-exhausted");
  if (credit) return need("out-of-credit");
  if (auth) return need(lane.lane.pays === "subscription" ? "sign-in-refused" : "key-refused");
}
