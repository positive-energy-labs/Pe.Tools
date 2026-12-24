import {
  checkReading,
  readingDeclarationSchema,
  readingNameSchema,
  type Decision,
  type DecisionSubject,
  type JsonValue,
  type ReadingDeclaration,
  type ReadingName,
  type ReadingValue,
} from "@pe/host-contracts/agent";
import { Context, Effect, Layer } from "effect";
import type { RequestIdentity } from "../ports.ts";
import type { FeedDeps, Refused, RevitRead, WorkRead } from "../services.ts";

export interface ReadingRow {
  readonly label: string;
  readonly values: Readonly<Record<string, ReadingValue>>;
  readonly facts?: Readonly<Record<string, JsonValue>>;
}
export interface PublishedReading {
  readonly rows: ReadonlyMap<DecisionSubject, ReadingRow>;
  readonly sha256?: string;
  readonly facts?: unknown;
}
type ReadingR = RevitRead | WorkRead | FeedDeps | RequestIdentity;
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
    publish(name: ReadingName, declaration: ReadingDeclaration, read: ReadingPublisher) {
      const key = readingNameSchema.parse(name);
      if (publishers.has(key)) throw Error(`The reading ${key} is already published`);
      const entry = { declaration: readingDeclarationSchema.parse(declaration), read };
      publishers.set(key, entry);
      return () => {
        if (publishers.get(key) === entry) publishers.delete(key);
      };
    },
    consume(name: ReadingName, subject: string): Effect.Effect<ConsumedReading, never, ReadingR> {
      const publisher = publishers.get(name);
      if (!publisher)
        return Effect.succeed({ ok: false, reason: `nothing on this computer publishes ${name}` });
      return publisher.read(subject).pipe(
        Effect.map((read) => ({ ok: true as const, declaration: publisher.declaration, ...read })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, reason: error.message })),
      );
    },
  };
}

export class Readings extends Context.Service<Readings, ReturnType<typeof makeReadings>>()(
  "pe/Readings",
) {
  static readonly layer = Layer.sync(Readings, makeReadings);
}

type Basis = Extract<Decision, { kind: "value" }>["basis"];
export type InputsCheck =
  | { readonly state: "unchanged" }
  | {
      readonly state: "changed";
      readonly changes: readonly {
        readonly label: string;
        readonly field: string;
        readonly recorded: ReadingValue;
        readonly current: ReadingValue;
      }[];
    }
  | { readonly state: "cant-check"; readonly reason: string };

export function checkInputs(
  basis: Basis,
  current: ReadonlyMap<ReadingName, ConsumedReading>,
): InputsCheck {
  if (!basis?.inputs.length)
    return { state: "cant-check", reason: "it was recorded without the values it was based on" };
  const changes: Extract<InputsCheck, { state: "changed" }>["changes"][number][] = [];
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
