import { agentSettingsActSchema } from "@pe/agent-contracts/agent-settings";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { AgentSettingsRefusal, type AgentSettingsDoor } from "./engine/agent-settings.ts";
const settingsRefusals = {
  "invalid-act": [400, "Invalid agent settings change."],
  "invalid-field": [400, "This setting does not accept that value."],
  "missing-instance": [409, "The provider instance is unavailable."],
  "missing-program": [409, "The executable is missing. Choose its path in Settings."],
} as const;

export const settingsResponse = Effect.fn("AgentSettingsDoor.respond")(function* (
  request: HttpServerRequest.HttpServerRequest,
  read: boolean,
  door?: AgentSettingsDoor["Service"],
) {
  if (!door)
    return read
      ? HttpServerResponse.jsonUnsafe(null)
      : HttpServerResponse.jsonUnsafe(
          { error: "Agent settings are unavailable." },
          { status: 503 },
        );
  const result = read
    ? door.read()
    : request.json.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(agentSettingsActSchema, { onExcessProperty: "error" }),
        ),
        Effect.mapError(() => new AgentSettingsRefusal({ problem: "invalid-act" })),
        Effect.flatMap(door.act),
      );
  return yield* result.pipe(
    Effect.map((snapshot) => HttpServerResponse.jsonUnsafe(snapshot)),
    Effect.catchTags({
      AgentSettingsRefusal: ({ problem }) => {
        const [status, error] = settingsRefusals[problem];
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error }, { status }));
      },
      SettingsWriteTimeout: ({ stage }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error:
                stage === "waiting"
                  ? "Settings are still being saved. Try again shortly."
                  : "The settings request timed out. Check the current setting and try again.",
            },
            { status: stage === "waiting" ? 409 : 504 },
          ),
        ),
      GatewaySaveDeadline: ({ committed }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error: committed
                ? "New gateway setting saved. Setup checks are pending."
                : "The save timed out. The previous gateway setting was kept.",
            },
            { status: 504 },
          ),
        ),
      // Sidecar errors can include config or credential values. Keep the HTTP response fixed.
      AgentSettingsUnavailable: ({ offline }) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            offline
              ? { error: "Agent settings are unavailable." }
              : { error: "The engine could not complete the settings request." },
            { status: offline ? 503 : 502 },
          ),
        ),
    }),
  );
});
