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
  type AppliedGatewayCatalog,
  type GatewayModelRoute,
} from "./gateway-models.ts";
import { managedClaude } from "./provider-ids.ts";
import type { ProviderModel, Providers, TurnItem } from "./wire.ts";
import type { Effect } from "effect";

export type LaneRoutes = Record<Lane["engine"], InferenceRoute>;
type Needs = Extract<Lane["state"], { is: "needs" }>;
export type LaneResult = { model: Model } | Needs;
export type LaneRoute = { instanceId: string; lane: Omit<Lane, "state">; route: InferenceRoute };

export function laneRoutes(routes: LaneRoutes): readonly LaneRoute[] {
  return (["codex", "claude"] as const).map((engine) => {
    const route = routes[engine];
    const { gateway, credential } = route;
    const pays = credential === "none" ? "subscription" : credential;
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
    const id = LaneId.make(
      createHash("sha256")
        .update(JSON.stringify([engine, pays, gateway]))
        .digest("hex"),
    );
    return {
      instanceId: engine === "codex" ? "codex" : managedClaude,
      route,
      lane: {
        id,
        engine,
        pays,
        via,
        label: `${name} · ${payer}, ${via.kind === "gateway" ? `via ${via.name}` : "direct"}`,
      },
    };
  });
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
  { route, lane }: LaneRoute,
  provider: (typeof Providers.Type)[number] | undefined,
  gatewayRoute: GatewayModelRoute | undefined,
  reading: Effect.Success<AppliedGatewayCatalog["read"]> | undefined,
  result: LaneResult | undefined,
): Lane["state"] {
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
  if (!provider) return { is: "checking" };
  if (provider.installed === false)
    return {
      is: "needs",
      act: "install",
      what: provider.message || `${lane.engine === "codex" ? "Codex" : "Claude"} is not installed.`,
    };
  if (gatewayRoute) {
    const match = gatewayModelMatch(
      gatewayRoute,
      reading,
      new Set(models.map(({ model }) => model)),
    );
    if (typeof match === "string")
      return { is: "needs", act: reading ? "fix-gateway" : "retry-gateway", what: match };
    return ready(models.filter(({ model }) => match.has(model))) ?? { is: "checking" };
  }
  if (route.credential === "none" || provider.auth?.status === "unauthenticated")
    return {
      is: "needs",
      act:
        lane.pays === "subscription"
          ? "sign-in"
          : lane.pays === "personal-key"
            ? "add-key"
            : "none",
      what: provider.message || "Sign in or add an API key to use this engine.",
    };
  if (
    provider.availability === "unavailable" ||
    (provider.auth && provider.auth.status !== "authenticated")
  )
    return { is: "checking" };
  return ready(models) ?? { is: "checking" };
}

export function refusedLane(
  lane: LaneRoute,
  detail: NonNullable<typeof TurnItem.Type.failure>,
): Needs | undefined {
  const what = detail.message.trim();
  if (!what) return;
  if (
    /credit balance|insufficient[_ ](?:quota|credits?|funds)|out of credits|payment required/i.test(
      what,
    ) ||
    detail.code === "api_error_402"
  )
    return { is: "needs", what, act: "none" };
  if (/\bENOENT\b|executable.*not found|not installed/i.test(what))
    return { is: "needs", what, act: "install" };
  if (
    detail.code === "api_error_401" ||
    detail.code === "api_error_403" ||
    /not logged in|signed out|sign[ -]in required|authentication failed|(?:invalid|incorrect) (?:api[ -]?)?key|invalid bearer|unauthorized/i.test(
      what,
    )
  ) {
    const act = (
      {
        subscription: "sign-in",
        "personal-key": "add-key",
        "firm-key": "none",
        "gateway-key": "fix-gateway",
      } satisfies Record<Lane["pays"], LaneAct>
    )[lane.lane.pays];
    return { is: "needs", what, act };
  }
}
