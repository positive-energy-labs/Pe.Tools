import { Effect, Schema } from "effect";
import type { SessionEngine } from "./engine.ts";

const policySettings = Schema.Struct({
  enableAgentBrowserAccess: Schema.Boolean,
  projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
});
const decode = Schema.decodeUnknownEffect(policySettings);
const enabledOverrides = (settings: typeof policySettings.Type) =>
  Object.entries(settings.projectSettingsOverrides ?? {}).filter(
    ([, project]) => project.enableAgentBrowserAccess === true,
  );

class EngineBrowserPolicyRefused extends Schema.TaggedError<EngineBrowserPolicyRefused>()(
  "EngineBrowserPolicyRefused",
  {},
) {}

/** Pe owns this isolated engine's effective browser policy, including saved project overrides. */
export const disableEngineBrowser = Effect.fn("T3Engine.disableBrowser")(function* (
  settings: SessionEngine["settings"],
) {
  const previous = yield* settings.getSettings();
  const current = yield* decode(previous);
  const overrides = enabledOverrides(current);
  if (!current.enableAgentBrowserAccess && !overrides.length) return previous;
  yield* settings.updateSettings({
    patch: {
      enableAgentBrowserAccess: false,
      ...(overrides.length && {
        projectSettingsOverrides: Object.fromEntries(
          overrides.map(([id, project]) => [id, { ...project, enableAgentBrowserAccess: false }]),
        ),
      }),
    },
  });
  const observed = yield* settings.getSettings();
  const applied = yield* decode(observed);
  if (applied.enableAgentBrowserAccess || enabledOverrides(applied).length)
    return yield* new EngineBrowserPolicyRefused();
  return observed;
});
