import type { AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Cache, Effect, Option, Schema } from "effect";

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
    } satisfies NonNullable<AgentSettingsSnapshot["gatewayModels"]>;
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const makeGatewayModelReader = Effect.fn("GatewayModels.makeReader")(function* () {
  // Room for a gateway change and back, so a pending lookup is not evicted and repeated.
  const cache = yield* Cache.make({
    capacity: 4,
    timeToLive: "1 minute",
    lookup: readGatewayModels,
  });
  return (gateway: string) => Cache.get(cache, gateway);
});
