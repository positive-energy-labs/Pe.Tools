import { Effect, Schema } from "effect";
import type { T3SettingsClient } from "./agent-settings.ts";
import type { engineDiagnostics } from "./diagnostic.ts";
import { T3SettingsFailure } from "./rpc.ts";
import { ProgramPathUnconfirmed } from "./settings-write.ts";

const providerMap = Schema.Struct({
  providerInstances: Schema.Record(Schema.String, Schema.JsonObject),
});
const decode = Schema.decodeUnknownEffect(providerMap);
const object = Schema.decodeUnknownOption(Schema.JsonObject);

export function programPathSettings(client: T3SettingsClient, log: typeof engineDiagnostics) {
  type Paths = ReadonlyMap<string, unknown>;
  let pending: { before: Paths; wanted: Paths; acknowledged: boolean; engine: string } | undefined;
  const settings = () =>
    client.getSettings().pipe(
      Effect.flatMap(decode),
      Effect.map((row) => row.providerInstances),
    );
  const path = (instance: Schema.JsonObject | undefined) => {
    const config = object(instance?.config);
    if (config._tag === "None") return undefined;
    const binary = config.value.binaryPath;
    const driver = instance?.driver;
    return binary === (driver === "claudeAgent" ? "claude" : driver) ? undefined : binary;
  };

  const confirm = Effect.fn("ProgramPathSettings.confirm")(function* () {
    const write = pending;
    if (!write) return;
    const result = yield* settings().pipe(Effect.result);
    if (pending !== write) return;
    const matches = (paths: Paths) =>
      result._tag === "Success" &&
      [...paths].every(
        ([id, expected]) =>
          Object.hasOwn(result.success, id) && path(result.success[id]) === expected,
      );
    if (matches(write.wanted)) {
      pending = undefined;
      yield* log.event("program-path-save", { engine: write.engine, outcome: "saved" });
      return;
    }
    const observed =
      result._tag === "Failure" ? "unreadable" : matches(write.before) ? "previous" : "different";
    if (write.acknowledged && result._tag === "Success") pending = undefined;
    yield* log.event("program-path-save", {
      engine: write.engine,
      outcome: "unconfirmed",
      observed,
    });
    return yield* new ProgramPathUnconfirmed({ observed });
  });

  const apply = Effect.fn("ProgramPathSettings.apply")(function* (
    engine: string,
    ids: readonly string[],
    selected: string | undefined,
  ) {
    yield* confirm();
    const current = yield* settings();
    const updated = { ...current };
    const before = new Map<string, unknown>();
    const wanted = new Map<string, unknown>();
    for (const id of ids) {
      const instance = current[id];
      if (!instance || path(instance) === selected) continue;
      const decoded = object(instance.config);
      const config = decoded._tag === "Some" ? { ...decoded.value } : {};
      before.set(id, path(instance));
      wanted.set(id, selected);
      if (selected === undefined) delete config.binaryPath;
      else config.binaryPath = selected;
      updated[id] = { ...instance, config };
    }
    if (!wanted.size) return false;
    const write = { before, wanted, engine, acknowledged: false };
    // Nothing suspends between the settings read and dispatching the patch.
    pending = write;
    const saved = yield* client
      .updateSettings({ patch: { providerInstances: updated } })
      .pipe(Effect.result);
    if (saved._tag === "Success") write.acknowledged = true;
    else if (saved.failure instanceof T3SettingsFailure && !saved.failure.uncertain) {
      pending = undefined;
      return yield* saved.failure;
    }
    yield* confirm();
    return true;
  });

  // A read of the previous value after a deadline cannot fence a commit still at T3.
  const update: T3SettingsClient["updateSettings"] = (input) =>
    confirm().pipe(Effect.andThen(Effect.suspend(() => client.updateSettings(input))));

  return { apply, confirm, update };
}
