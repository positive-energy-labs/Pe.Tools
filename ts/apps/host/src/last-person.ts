import { LastPerson, personKeySchema, type PersonKey } from "@pe/host-contracts/agent";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { Effect, Layer, Option } from "effect";
import { DesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { readKvJson, updateKvJson, writeKvJson } from "./pe-db-kv.ts";

const NS = "identity";
const KEY = "last-person";
const FIRST = "first-person";

export const lastPersonState = (
  config: Pick<DesktopHostConfigValue, "serviceName" | "stateTree">,
): StateDirectory => config.stateTree().directory("host", config.serviceName);

const readLastPerson = (state: StateDirectory): Option.Option<PersonKey> =>
  Option.map(Option.fromUndefinedOr(readKvJson(state, NS, KEY, personKeySchema)), (stored) =>
    personKeySchema.parse(stored),
  );

export function sawPerson(state: StateDirectory, username: string): void {
  const person = personKeySchema.safeParse(username.trim());
  if (!person.success) return;
  updateKvJson(state, NS, FIRST, personKeySchema, (first) => first ?? person.data);
  writeKvJson(state, NS, KEY, person.data, personKeySchema);
}

export const LastPersonLive = Layer.effect(
  LastPerson,
  Effect.map(DesktopHostConfig, (config) => {
    const state = lastPersonState(config);
    return {
      read: Effect.sync(() => readLastPerson(state)),
      first: Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(readKvJson(state, NS, FIRST, personKeySchema)), (first) =>
          personKeySchema.parse(first),
        ),
      ),
    };
  }),
);
