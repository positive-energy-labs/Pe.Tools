import { LastPerson, personKeySchema, type PersonKey } from "@pe/host-contracts/agent";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { Refused } from "@pe/host-core";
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

export function signInKeeper(state: StateDirectory) {
  let kept = "";
  return (
    documents: ReadonlyArray<{ readonly projectBinding?: { readonly username: string } }>,
  ) => {
    for (const { projectBinding } of documents) {
      const username = projectBinding?.username.trim();
      if (!username || username === kept) continue;
      try {
        sawPerson(state, username);
        kept = username;
      } catch (error) {
        console.warn("Could not keep the Revit sign-in for when Revit is closed", error);
      }
    }
  };
}

export const recordingPerson = Effect.gen(function* () {
  const seen = yield* (yield* LastPerson).read;
  if (Option.isSome(seen)) return seen.value;
  return yield* new Refused({
    next: { kind: "person" },
    problem: "decision.person-unknown",
    status: 409,
    message:
      "This computer has never seen an Autodesk sign-in, so Pe cannot say who is recording this. Open a model in Revit here once while signed in, then record it again.",
  });
});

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
