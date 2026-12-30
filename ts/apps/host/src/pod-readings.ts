import {
  feedDep,
  sameOpenFence,
  type DocumentKey,
  type ReadingDeclaration,
  type ReadingName,
} from "@pe/host-contracts/agent";
import type { readingPublicationSchema } from "@pe/host-contracts/agent/reads/pods";
import { Refused, RevitRead, type FleetDocument } from "@pe/host-core";
import type { Readings } from "@pe/host-core/readings";
import { recordFeedDep } from "@pe/host-core/reads";
import { Effect } from "effect";
import type { z } from "zod";
import { podProducts } from "./pod-index.ts";

export type ReadingPublication = z.output<typeof readingPublicationSchema>;
type ReadingRows = NonNullable<ReadingPublication["rows"]>;

interface Held {
  readonly declaration: ReadingDeclaration;
  readonly withdraw: () => void;
  readonly rows: Map<DocumentKey, Published | "withdrawn">;
}
interface Published {
  readonly rows: ReadingRows;
  readonly readAt: ReadingPublication["readAt"];
}

function rowsProblem({ fields }: ReadingDeclaration, rows: ReadingRows): string | null {
  const seen = new Set<string>();
  for (const { subject, label, values } of rows) {
    if (seen.has(subject)) return `${label}: this element is listed twice.`;
    seen.add(subject);
    const extra = Object.keys(values).find((field) => !Object.hasOwn(fields, field));
    if (extra) return `${label}: pod.json declares no field '${extra}' for this reading.`;
    for (const [field, { unit }] of Object.entries(fields)) {
      const sent = values[field];
      if (!sent) return `${label}: '${field}' is missing. Send value null when it is not known.`;
      if (sent.unit !== unit)
        return `${label}: '${field}' is declared in ${unit ?? "no unit"} and was sent in ${sent.unit ?? "no unit"}.`;
    }
  }
  return null;
}

const openingsOf = (document: DocumentKey, documents: readonly FleetDocument[]) =>
  documents.filter(({ act }) => act.key === document);

export function podReadings(
  readings: Readings["Service"],
  changed: (name: ReadingName, document: DocumentKey) => void,
) {
  const held = new Map<ReadingName, Held>();
  const declarations = () =>
    new Map(
      podProducts().flatMap(
        ({ product }) =>
          Object.entries(product.publishes ?? {}) as [ReadingName, ReadingDeclaration][],
      ),
    );
  return {
    follow() {
      const declared = declarations();
      for (const [name, { declaration, withdraw, rows }] of held) {
        if (JSON.stringify(declared.get(name)) === JSON.stringify(declaration)) continue;
        withdraw();
        held.delete(name);
        for (const document of rows.keys()) changed(name, document);
      }
      for (const [name, declaration] of declared) {
        if (held.has(name) || readings.publishes(name)) continue;
        const rows: Held["rows"] = new Map();
        const withdraw = readings.publish(
          name,
          declaration,
          Effect.fn("PodReadings.read")(function* (subject) {
            const document = subject as DocumentKey;
            const published = rows.get(document);
            if (!published || published === "withdrawn")
              return yield* new Refused({
                next: { kind: "again" },
                problem: "reading.not-published",
                status: 409,
                message:
                  published === "withdrawn"
                    ? `The Pod '${name.split(".")[0]}' withdrew ${name}. Read again on its Page.`
                    : `The Pod '${name.split(".")[0]}' has not published ${name} for this model since Pe started. Open its Page on this model.`,
              });
            yield* recordFeedDep(feedDep.document(document));
            const { readAt } = published;
            const opened = openingsOf(document, yield* (yield* RevitRead).documents);
            const modelChanged =
              readAt &&
              opened.length > 0 &&
              !opened.some(
                ({ act, changeRevision }) =>
                  sameOpenFence(act.fence, readAt.fence) && changeRevision <= readAt.revision,
              );
            return {
              rows: new Map(published.rows.map(({ subject, ...row }) => [subject, row])),
              ...(modelChanged && { modelChanged }),
            };
          }),
        );
        held.set(name, { declaration, withdraw, rows });
      }
    },
    put(
      pod: string,
      { name, document, rows, readAt }: ReadingPublication,
      documents: readonly FleetDocument[],
    ): string | null {
      const [owner] = name.split(".");
      if (owner !== pod)
        return `'${name}' belongs to '${owner}'. '${pod}' publishes only names that start with '${pod}.'.`;
      const reading = held.get(name);
      if (!reading)
        return declarations().has(name)
          ? `'${name}' is already published by the built-in '${owner}'.`
          : `pod.json of '${pod}' does not declare that it publishes '${name}'.`;
      const problem = rows && rowsProblem(reading.declaration, rows);
      if (problem) return `Nothing was published. ${problem}`;
      const before = reading.rows.get(document);
      const [opening] = openingsOf(document, documents);
      const next = rows
        ? {
            rows,
            readAt:
              readAt ?? (opening && { fence: opening.act.fence, revision: opening.changeRevision }),
          }
        : null;
      if (next) reading.rows.set(document, next);
      else if (before && before !== "withdrawn") reading.rows.set(document, "withdrawn");
      if (JSON.stringify(before ?? null) !== JSON.stringify(reading.rows.get(document) ?? null))
        changed(name, document);
      return null;
    },
  };
}
