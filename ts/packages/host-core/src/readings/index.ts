import {
  checkReading,
  feedDep,
  readingDeclarationSchema,
  readingNameSchema,
  type Decision,
  type DecisionSubject,
  type InputsCheck,
  type JsonValue,
  type ReadingDeclaration,
  type ReadingName,
  type ReadingValue,
} from "@pe/host-contracts/agent";
import { Context, Effect, Layer } from "effect";
import type { RequestIdentity } from "../ports.ts";
import { recordFeedDep } from "../reads/feed-deps.ts";
import type { FeedDeps, HomeRead, Refused, RevitRead, WorkRead } from "../services.ts";

export interface ReadingRow {
  readonly label: string;
  readonly values: Readonly<Record<string, ReadingValue>>;
  readonly facts?: Readonly<Record<string, JsonValue>>;
}
export interface PublishedReading {
  readonly rows: ReadonlyMap<DecisionSubject, ReadingRow>;
  readonly sha256?: string;
  readonly facts?: unknown;
  readonly modelChanged?: true;
}
type ReadingR = HomeRead | RevitRead | WorkRead | FeedDeps | RequestIdentity;
export type ReadingPublisher = (
  subject: string,
) => Effect.Effect<PublishedReading, Refused, ReadingR>;
export type ConsumedReading =
  | ({ readonly ok: true; readonly declaration: ReadingDeclaration } & PublishedReading)
  | { readonly ok: false; readonly reason: string };

export function makeReadings() {
  const publishers = new Map<
    string,
    { readonly declaration: ReadingDeclaration; readonly read: ReadingPublisher }
  >();
  return {
    publishes: (name: ReadingName) => publishers.has(name),
    publish(name: ReadingName, declaration: ReadingDeclaration, read: ReadingPublisher) {
      const key = readingNameSchema.parse(name);
      if (publishers.has(key)) throw Error(`The reading ${key} is already published`);
      publishers.set(key, { declaration: readingDeclarationSchema.parse(declaration), read });
      return () => void publishers.delete(key);
    },
    consume(name: ReadingName, subject: string): Effect.Effect<ConsumedReading, never, ReadingR> {
      const publisher = publishers.get(name);
      const read: Effect.Effect<ConsumedReading, never, ReadingR> = publisher
        ? publisher.read(subject).pipe(
            Effect.map((rows) => ({
              ok: true as const,
              declaration: publisher.declaration,
              ...rows,
            })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, reason: error.message })),
          )
        : Effect.succeed({ ok: false, reason: `nothing on this computer publishes ${name}` });
      return recordFeedDep(feedDep.reading(name, subject)).pipe(Effect.andThen(read));
    },
  };
}

export class Readings extends Context.Service<Readings, ReturnType<typeof makeReadings>>()(
  "pe/Readings",
) {
  static readonly layer = Layer.sync(Readings, makeReadings);
}

type Basis = Extract<Decision, { kind: "value" }>["basis"];
export function checkInputs(
  basis: Basis,
  current: ReadonlyMap<ReadingName, ConsumedReading>,
): InputsCheck {
  if (!basis?.inputs.length)
    return { state: "cant-check", reason: "it was recorded without the values it was based on" };
  const changes: Extract<InputsCheck, { state: "changed" }>["changes"] = [];
  const unread: string[] = [];
  for (const { reading, subject, values } of basis.inputs) {
    const now = current.get(reading);
    if (!now?.ok) {
      unread.push(now?.reason ?? `${reading} was not read`);
      continue;
    }
    const row = subject && now.rows.get(subject);
    if (!row) {
      unread.push(`${reading} no longer has ${subject ?? "the thing it was recorded for"}`);
      continue;
    }
    const check = checkReading(now.declaration, values, row.values);
    if (check.state === "cant-check") unread.push(`${row.label}: ${check.reason}`);
    if (check.state === "changed")
      for (const { field, ...change } of check.changes)
        changes.push({
          label: row.label,
          field: now.declaration.fields[field]?.label ?? field,
          ...change,
        });
  }
  if (changes.length) return { state: "changed", changes };
  return unread.length
    ? { state: "cant-check", reason: [...new Set(unread)].join("; ") }
    : { state: "unchanged" };
}
