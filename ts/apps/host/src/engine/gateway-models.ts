import type { AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import type { AgentModels } from "@pe/agent-contracts/pea-session";
import { Cache, Effect, Option, Schema } from "effect";
import type { InferenceCredential } from "../t3-provider-homes.ts";

type GatewayReading = NonNullable<AgentSettingsSnapshot["gatewayModels"]>;

export type GatewayModelRoute = {
  endpoint: "/v1/responses" | "/v1/messages";
  credential: InferenceCredential;
};

export type AppliedGatewayCatalog = {
  routes: ReadonlyMap<string, GatewayModelRoute>;
  read: Effect.Effect<GatewayReading | undefined>;
};

const gatewayModelList = Schema.Struct({ data: Schema.Array(Schema.Unknown) });
const decodeGatewayModel = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.NonEmptyString,
    metadata: Schema.optionalKey(Schema.Unknown),
    supported_endpoints: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeMetadata = Schema.decodeUnknownOption(
  Schema.Struct({
    provider: Schema.optionalKey(Schema.Unknown),
    locked: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeProvider = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Unknown),
    requires_client_auth: Schema.optionalKey(Schema.Unknown),
  }),
);
const decodeEndpoints = Schema.decodeUnknownOption(Schema.Array(Schema.String));

class GatewayModelsUnavailable extends Schema.TaggedError<GatewayModelsUnavailable>()(
  "GatewayModelsUnavailable",
  {},
) {}

const gatewayModelListLimit = 1_000_000;

const readGatewayModels = Effect.fn("GatewayModels.read")(
  function* (gateway: string) {
    const payload = yield* Effect.tryPromise({
      try: async (signal): Promise<unknown> => {
        const response = await fetch(`${gateway}/v1/models`, {
          method: "GET",
          credentials: "omit",
          // A followed redirect could leave the gateway. "error" rejects before the body can be
          // cancelled and leaves the connection open, so take the 3xx and cancel it below.
          redirect: "manual",
          signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new GatewayModelsUnavailable();
        }
        // A model list is kilobytes. Leaving the loop early cancels the stream.
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > gatewayModelListLimit) throw new GatewayModelsUnavailable();
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      },
      catch: () => new GatewayModelsUnavailable(),
    });
    const { data } = yield* Schema.decodeUnknownEffect(gatewayModelList)(payload);
    return {
      gateway,
      models: data.flatMap((value) => {
        const row = decodeGatewayModel(value);
        if (Option.isNone(row)) return [];
        const { id, metadata, supported_endpoints } = row.value;
        const details = Option.getOrUndefined(decodeMetadata(metadata));
        const provider = Option.getOrUndefined(decodeProvider(details?.provider));
        const endpoints = Option.getOrUndefined(decodeEndpoints(supported_endpoints));
        return [
          {
            id,
            ...(typeof provider?.id === "string" ? { providerId: provider.id } : {}),
            ...(typeof provider?.requires_client_auth === "boolean"
              ? { requiresClientAuth: provider.requires_client_auth }
              : {}),
            ...(details && Object.hasOwn(details, "locked")
              ? { locked: typeof details.locked === "boolean" ? details.locked : "malformed" }
              : {}),
            ...(endpoints ? { endpoints } : {}),
          },
        ];
      }),
    } satisfies GatewayReading;
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const makeGatewayModelReader = Effect.fn("GatewayModels.makeReader")(function* () {
  // Room for a gateway change and back, so a pending lookup is not evicted and repeated.
  const lastGood = yield* Cache.make({
    capacity: 4,
    timeToLive: "75 seconds",
    lookup: (_gateway: string): Effect.Effect<GatewayReading | undefined> =>
      Effect.succeed(undefined),
  });
  const cache = yield* Cache.makeWith(
    (gateway: string) =>
      readGatewayModels(gateway).pipe(
        Effect.tap((reading) => (reading ? Cache.set(lastGood, gateway, reading) : Effect.void)),
      ),
    {
      capacity: 4,
      timeToLive: (exit) => (exit._tag === "Success" && exit.value ? "1 minute" : "5 seconds"),
    },
  );
  return Effect.fn("GatewayModels.get")(function* (gateway: string) {
    const reading = yield* Cache.get(cache, gateway);
    return reading ?? Option.getOrUndefined(yield* Cache.getOption(lastGood, gateway));
  });
});

export type GatewayModelReader = Effect.Success<ReturnType<typeof makeGatewayModelReader>>;

function gatewayModelMatch(
  route: GatewayModelRoute,
  reading: GatewayReading | undefined,
  models?: ReadonlySet<string>,
): ReadonlySet<string> | string {
  if (!reading) return "The gateway did not answer the model-list request.";
  const { endpoint, credential } = route;
  if (credential === "none" || credential === "firm-key")
    return "The applied credential cannot be used through the gateway.";
  const requiresClientAuth = credential !== "gateway-key";
  const listed = models ? reading.models.filter(({ id }) => models.has(id)) : reading.models;
  if (!listed.length) return "The gateway does not list the model.";
  const supported = listed.filter((row) => row.endpoints?.includes(endpoint));
  if (!supported.length)
    return listed.some((row) => row.endpoints === undefined)
      ? "The gateway model's supported endpoints are unknown."
      : `The gateway does not list the model for ${endpoint}.`;
  const matching = supported.filter((row) => row.requiresClientAuth === requiresClientAuth);
  if (!matching.length)
    return supported.some((row) => row.requiresClientAuth === undefined)
      ? "The gateway model's sign-in requirement is unknown."
      : requiresClientAuth
        ? "The gateway lists no matching model that uses your credentials."
        : "The gateway lists no matching model that works without signing in.";

  // The observed gateway emits the flag only for locks (202 true, 0 false, 7 omitted
  // on 2026-11-29). An omitted lock is eligible. Sign-in still requires an explicit value.
  const unlocked = matching.filter((row) => row.locked === undefined || row.locked === false);
  if (unlocked.length) return new Set(unlocked.map(({ id }) => id));
  return matching.some((row) => row.locked === "malformed")
    ? "The gateway model's lock flag is malformed."
    : "The gateway has locked the model.";
}

export function gatewayModelRefusal(
  route: GatewayModelRoute,
  reading: GatewayReading | undefined,
  models: ReadonlySet<string>,
): string | undefined {
  const match = gatewayModelMatch(route, reading, models);
  return typeof match === "string" ? match : undefined;
}

export function offerGatewayModels(
  models: AgentModels["models"],
  routes: AppliedGatewayCatalog["routes"],
  reading: GatewayReading | undefined,
): AgentModels["models"] {
  const matches = new Map(
    [...routes].map(([instanceId, route]) => [instanceId, gatewayModelMatch(route, reading)]),
  );
  return models.filter(({ instanceId, model }) => {
    const match = matches.get(instanceId);
    return match === undefined || (typeof match !== "string" && match.has(model));
  });
}

// These prefixes identify the engines' own model families. A namespaced gateway id such
// as openai/gpt-6.2-sol cannot supplement the list, but may be listed explicitly by T3.
const nativeModelPrefix = { "/v1/responses": "gpt-", "/v1/messages": "claude-" };

const stringArray = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const jsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));
const jsonObject = Schema.is(Schema.JsonObject);

/** T3 v0.1.13 projects customModels into its catalog with the driver's own capabilities. */
export function gatewayModelConfig(
  config: Schema.JsonObject,
  route: GatewayModelRoute | undefined,
  reading: GatewayReading | undefined,
): Schema.JsonObject {
  if (route && !reading) return config;
  const previous = Option.getOrUndefined(stringArray(config.peaGatewayModelIds)) ?? [];
  if (!route && !previous.length) return config;
  const custom = Option.getOrUndefined(jsonArray(config.customModels ?? []));
  if (!custom) return config;
  const previousIds = new Set(previous);
  const retained = custom.filter((entry) => typeof entry !== "string" || !previousIds.has(entry));
  const retainedIds = new Set(
    retained.map((entry) =>
      typeof entry === "string" ? entry : jsonObject(entry) ? entry.slug : undefined,
    ),
  );
  const match = route ? gatewayModelMatch(route, reading) : undefined;
  const eligible = new Set(
    route && match && typeof match !== "string"
      ? [...match].filter(
          (id) => id.startsWith(nativeModelPrefix[route.endpoint]) && !retainedIds.has(id),
        )
      : [],
  );
  const surviving = previous.filter((id) => eligible.delete(id));
  const added = [...surviving, ...[...eligible].sort()];
  const customIds = new Set(custom);
  if (
    previous.length === added.length &&
    added.every((id, i) => id === previous[i] && customIds.has(id))
  )
    return config;

  const { peaGatewayModelIds: _previous, ...rest } = config;
  const customModels = [...retained, ...added];
  return { ...rest, customModels, ...(added.length ? { peaGatewayModelIds: added } : {}) };
}
