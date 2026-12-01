import { createHash } from "node:crypto";
import {
  LaneId,
  type Lane,
  type LaneAct,
  type Model,
  type ModelTrait,
} from "@pe/agent-contracts/pea-session";
import type { InferenceRoute } from "../t3-provider-homes.ts";
import {
  gatewayModelMatch,
  type GatewayReading,
  type GatewayModelRoute,
} from "./gateway-models.ts";
import type { ProviderModel, Providers, TurnItem } from "./wire.ts";

type Needs = Extract<Lane["state"], { is: "needs" }>;
export type LaneResult = { model: Model } | Needs;
export type LaneRoute = {
  instanceId: LaneId;
  setupInstanceId: LaneId;
  lane: Omit<Lane, "state">;
  route: InferenceRoute;
  gatewayRoute?: GatewayModelRoute;
  reading?: GatewayReading;
  missingKey: boolean;
};
export type AppliedLanes = readonly LaneRoute[];

const instanceIdFor = (engine: Lane["engine"], route: InferenceRoute, revision?: string) =>
  LaneId.make(
    // T3 provider instance slugs have a 64-character limit.
    `pea-${createHash("sha256")
      .update(JSON.stringify([engine, route.credential, route.gateway, revision]))
      .digest("hex")
      .slice(0, 60)}`,
  );

export function laneRoute(
  engine: Lane["engine"],
  route: InferenceRoute,
  keyRevision?: string,
): LaneRoute {
  const { gateway, credential: pays } = route;
  const via = gateway
    ? { kind: "gateway" as const, name: new URL(gateway).host }
    : { kind: "direct" as const };
  const name = engine === "codex" ? "Codex" : "Claude";
  const payer = {
    subscription: "Subscription",
    "personal-key": "Your API key",
    "gateway-key": "Gateway key",
    "firm-key": "Firm key",
  }[pays];
  const id = instanceIdFor(engine, route, keyRevision);
  return {
    instanceId: id,
    setupInstanceId: instanceIdFor(engine, { gateway: "", credential: "subscription" }),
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
    lane: {
      id,
      engine,
      pays,
      via,
      label: `${name} · ${payer}, ${via.kind === "gateway" ? `via ${via.name}` : "direct"}`,
    },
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
  { lane, gatewayRoute, reading, missingKey }: LaneRoute,
  provider: (typeof Providers.Type)[number] | undefined,
  result: LaneResult | undefined,
  subscription: (typeof Providers.Type)[number] | undefined,
): Lane["state"] {
  if (missingKey)
    return lane.pays === "personal-key"
      ? { is: "needs", act: "add-key", what: "Add your API key to use this lane." }
      : {
          is: "needs",
          act: "check-again",
          what: "Your firm must add its API key to use this lane.",
        };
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
  // The pinned T3 drivers use a placeholder with installed=false before their first probe.
  if (
    !provider ||
    provider.message?.endsWith("provider status has not been checked in this session yet.")
  )
    return { is: "checking" };
  if (provider.installed === false)
    return {
      is: "needs",
      act: "install",
      what:
        provider.message?.trim() ||
        `${lane.engine === "codex" ? "Codex" : "Claude"} is not installed.`,
    };
  const checkAgain = (fallback: string): Needs => ({
    is: "needs",
    act: "check-again",
    what: provider.message?.trim() || fallback,
  });
  const account = (gatewayRoute ? subscription : provider)?.auth;
  if (
    lane.pays === "subscription" &&
    (account?.status === "unauthenticated" ||
      (account?.type &&
        ["apiKey", "bedrock", "amazonBedrock", "customEndpoint"].includes(account.type)))
  )
    return { is: "needs", act: "sign-in", what: "Sign in to use your subscription on this lane." };
  if (gatewayRoute) {
    if (lane.pays === "subscription" && account?.status !== "authenticated") {
      if (
        !subscription ||
        subscription.message?.endsWith("provider status has not been checked in this session yet.")
      )
        return { is: "checking" };
      return checkAgain("Pea could not confirm your subscription.");
    }
    const match = gatewayModelMatch(
      gatewayRoute,
      reading,
      new Set(models.map(({ model }) => model)),
    );
    if (typeof match === "string")
      return { is: "needs", act: reading ? "fix-gateway" : "check-again", what: match };
    return (
      ready(models.filter(({ model }) => match.has(model))) ??
      checkAgain("The engine has no models that match the gateway.")
    );
  }
  if (provider.auth?.status === "unauthenticated")
    return {
      is: "needs",
      act:
        lane.pays === "subscription"
          ? "sign-in"
          : lane.pays === "personal-key"
            ? "add-key"
            : "check-again",
      what: provider.message?.trim() || "Sign in or add an API key to use this engine.",
    };
  if (
    provider.availability === "unavailable" ||
    (lane.pays === "subscription" && provider.auth?.status === "unknown")
  )
    return checkAgain("The engine could not confirm that it is available.");
  return ready(models) ?? checkAgain("The engine did not report any models.");
}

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
    return { is: "needs", what, act: "install" };

  const status =
    /^api_error_(\d{3})$/.exec(code ?? "")?.[1] ??
    (generic || wrappedHttp
      ? /^(?:unexpected status|API Error:)\s*(\d{3})\b/i.exec(what)?.[1]
      : undefined);
  const credit =
    status === "402" ||
    exhaustedQuota ||
    (lane.lane.engine === "claude" &&
      status === "400" &&
      /^(?:API Error:\s*400\b[:\s]*)?Credit balance is too low\b/i.test(what)) ||
    (generic &&
      !status &&
      /^(?:API Error:\s*)?(?:Credit balance is too low|Insufficient (?:credits?|funds)|Out of credits)\b/i.test(
        what,
      ));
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
  if (credit)
    return {
      is: "needs",
      what: lane.lane.pays === "firm-key" ? `${what} Your firm must top up its key.` : what,
      act: "check-again",
    };
  // The pinned Claude adapter can discard the upstream 400 reason. Offer recovery
  // for its generic terminal refusal without telling the person it was a billing failure.
  if (
    lane.lane.engine === "claude" &&
    lane.lane.pays !== "subscription" &&
    code === "api_error_400" &&
    detail.class === "provider_error" &&
    what === "Claude gave up after repeated API errors."
  )
    return { is: "needs", what, act: "check-again" };
  if (!auth) return;
  const act = (
    {
      subscription: "sign-in",
      "personal-key": "add-key",
      "firm-key": "check-again",
      "gateway-key": "fix-gateway",
    } satisfies Record<Lane["pays"], LaneAct>
  )[lane.lane.pays];
  return {
    is: "needs",
    what: lane.lane.pays === "firm-key" ? `${what} Your firm must check its key.` : what,
    act,
  };
}
