import { Effect, Schema } from "effect";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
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

const savedSettings = Schema.StructWithRest(
  Schema.Struct({
    projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
    projectAgentBrowserAccessOverrides: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Boolean),
    ),
  }),
  [Schema.JsonObject],
);

/** The pinned engine resolves an explicit --base-dir to userdata/settings.json before recovery. */
export async function stageDisabledEngineBrowser(baseDir: string) {
  const directory = join(baseDir, "userdata");
  const path = join(directory, "settings.json");
  const previous = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const settings = Schema.decodeUnknownSync(savedSettings)(JSON.parse(previous));
  const overrides = Object.entries(settings.projectSettingsOverrides ?? {}).filter(
    ([, row]) => row.enableAgentBrowserAccess === true,
  );
  const legacy = Object.entries(settings.projectAgentBrowserAccessOverrides ?? {}).filter(
    ([, enabled]) => enabled,
  );
  if (settings.enableAgentBrowserAccess === false && !overrides.length && !legacy.length) return;
  const next = {
    ...settings,
    enableAgentBrowserAccess: false,
    ...(legacy.length && {
      projectAgentBrowserAccessOverrides: {
        ...settings.projectAgentBrowserAccessOverrides,
        ...Object.fromEntries(legacy.map(([id]) => [id, false])),
      },
    }),
    ...(overrides.length && {
      projectSettingsOverrides: {
        ...settings.projectSettingsOverrides,
        ...Object.fromEntries(
          overrides.map(([id, row]) => [id, { ...row, enableAgentBrowserAccess: false }]),
        ),
      },
    }),
  };
  // Publish the pinned engine's own settings before it can start reading or writing the file.
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `settings.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export const checkEngineBrowserPolicy = Effect.fn("T3Engine.checkBrowserPolicy")(function* (
  settings: SessionEngine["settings"],
  readLocks?: SessionEngine["browserPolicyLocks"],
) {
  const observed = yield* settings.getSettings();
  const applied = yield* decode(observed);
  const overrides = enabledOverrides(applied);
  if (!applied.enableAgentBrowserAccess && !overrides.length) return false;
  if (readLocks) {
    const locks = new Set(yield* readLocks());
    const path = "enableAgentBrowserAccess";
    if (
      (applied.enableAgentBrowserAccess && locks.has(path)) ||
      (!applied.enableAgentBrowserAccess &&
        overrides.every(([id]) => locks.has(`projectSettingsOverrides.${id}.${path}`)))
    )
      return true;
  }
  return yield* new EngineBrowserPolicyRefused();
});
