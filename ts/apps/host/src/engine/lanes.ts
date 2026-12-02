import { createHash, randomUUID } from "node:crypto";
import {
  LaneId,
  type Lane,
  type LaneNeed,
  type Model,
  type ModelTrait,
} from "@pe/agent-contracts/pea-session";
import type { InferenceRoute } from "../t3-provider-homes.ts";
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
};
export type AppliedLanes = readonly LaneRoute[];
export const isKeyedSetup = (id: string) => /^pea-k[a-f0-9]{59}$/.test(id);
declare const personalRevision: unique symbol;
export type PersonalRevision = string & { readonly [personalRevision]: true };
export const randomPersonalRevision = () => randomUUID() as PersonalRevision;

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

/** A gateway as people read it: its host, and its path when it has one, so two gateways on one
 *  host never read alike ("gateway.example/team-a"). */
const gatewayName = (gateway: string) => {
  const url = new URL(gateway);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.host}${path}`;
};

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
    ? { kind: "gateway" as const, name: gatewayName(gateway) }
    : { kind: "direct" as const };
  const name = engine === "codex" ? "Codex" : "Claude";
  const payer = {
    subscription: "Subscription",
    "personal-key": "Your API key",
    "gateway-key": "Gateway key",
    "firm-key": "Firm key",
  }[pays];
  const id =
    keyRevision && (gateway || pays === "firm-key")
      ? keyedInstanceId(keyRevision as SecretDigest)
      : directInstanceId(
          engine,
          pays,
          pays === "personal-key" ? (keyRevision as PersonalRevision) : undefined,
          !!gateway,
        );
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
  { lane, gatewayRoute, reading, missingKey, unavailable }: LaneRoute,
  provider: (typeof Providers.Type)[number] | undefined,
  result: LaneResult | undefined,
  subscription: (typeof Providers.Type)[number] | undefined,
  subscriptionPending = false,
): Lane["state"] {
  if (unavailable) return need(unavailable);
  if (missingKey) return need("key-missing");
  if (provider?.enabled === false) return { is: "off" };
  if (result && "is" in result) return result;

  const models = (provider?.models ?? []).map(({ slug, name, capabilities }): Model => {
    const traits = capabilities?.optionDescriptors?.map(modelTrait);
    return { model: slug, label: name, ...(traits?.length ? { traits } : {}) };
  });
  const ready = ([first, ...rest]: readonly Model[]): Lane["state"] | undefined =>
    first ? { is: "ready", models: [first, ...rest] } : undefined;
  if (result) {
    const confirmed = models.find(({ model }) => model === result.model.model) ?? result.model;
    // The proven model survives a failed catalog refresh. Other gateway offerings still require
    // matching gateway evidence.
    const match = gatewayRoute ? gatewayModelMatch(gatewayRoute, reading) : undefined;
    return {
      is: "ready",
      models: [
        confirmed,
        ...models.filter(
          ({ model }) =>
            model !== confirmed.model &&
            (!gatewayRoute || (typeof match !== "string" && match?.has(model))),
        ),
      ],
    };
  }
  if (!provider || awaitingProviderProbe(provider)) return need("did-not-start");
  if (provider.installed === false) return need("not-installed");
  const account = (gatewayRoute ? subscription : provider)?.auth;
  if (
    lane.pays === "subscription" &&
    (account?.status === "unauthenticated" ||
      (account?.type &&
        ["apiKey", "bedrock", "amazonBedrock", "customEndpoint"].includes(account.type)))
  )
    return need("not-signed-in");
  if (gatewayRoute) {
    if (lane.pays === "subscription" && account?.status !== "authenticated") {
      if (subscriptionPending) return { is: "checking" };
      return need("subscription-unconfirmed");
    }
    const match = gatewayModelMatch(
      gatewayRoute,
      reading,
      new Set(models.map(({ model }) => model)),
    );
    if (typeof match === "string") return need(match);
    return ready(models.filter(({ model }) => match.has(model))) ?? need("gateway-no-model");
  }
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
    return need("not-installed");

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
