import type { DocumentKey, ReadingDeclaration, ReadingName } from "@pe/host-contracts/agent";
import type { readingPublicationSchema } from "@pe/host-contracts/agent/reads/pods";
import { Refused, type FleetDocument } from "@pe/host-core";
import { documentFreshnessVersion } from "@pe/host-core/fleet";
import type { Readings } from "@pe/host-core/readings";
import { Effect } from "effect";
import type { z } from "zod";
import { podProducts } from "./pod-index.ts";

export type ReadingPublication = z.output<typeof readingPublicationSchema>;
type ReadingRows = NonNullable<ReadingPublication["rows"]>;

interface Held {
  readonly declaration: ReadingDeclaration;
  readonly withdraw: () => void;
  readonly rows: Map<DocumentKey, Published>;
}
interface Published {
  readonly rows: ReadingRows;
  readonly readAt: number;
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

export function podReadings(
  readings: Readings["Service"],
  facts: { readonly last: number },
  changed: (name: ReadingName, document: DocumentKey) => void,
) {
  const held = new Map<ReadingName, Held>();
  const models = new Map<DocumentKey, { versions: ReadonlySet<string>; movedAt: number }>();
  const old = (document: DocumentKey, published: Published | undefined) =>
    published !== undefined && published.readAt <= (models.get(document)?.movedAt ?? -1);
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
        const withdraw = readings.publish(name, declaration, (document) => {
          const published = rows.get(document as DocumentKey);
          return published
            ? Effect.succeed({
                rows: new Map(published.rows.map(({ subject, ...row }) => [subject, row])),
                ...(old(document as DocumentKey, published) && { modelChanged: true as const }),
              })
            : Effect.fail(
                new Refused({
                  problem: "reading.not-published",
                  status: 409,
                  message: `The Pod '${name.split(".")[0]}' has not published ${name} for this model since Pe started. Open its Page on this model.`,
                }),
              );
        });
        held.set(name, { declaration, withdraw, rows });
      }
    },
    follows(documents: readonly FleetDocument[]) {
      for (const [document, opened] of Map.groupBy(documents, ({ act }) => act.key)) {
        const versions = new Set(opened.map(documentFreshnessVersion));
        const before = models.get(document);
        const moved = before !== undefined && !versions.isSubsetOf(before.versions);
        const current = [...held].filter(([, { rows }]) => {
          const published = rows.get(document);
          return published && !old(document, published);
        });
        models.set(document, { versions, movedAt: moved ? facts.last : (before?.movedAt ?? -1) });
        if (moved) for (const [name] of current) changed(name, document);
      }
    },
    put(pod: string, { name, document, rows, readAt }: ReadingPublication): string | null {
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
      const wasOld = old(document, before);
      if (rows) reading.rows.set(document, { rows, readAt: readAt ?? facts.last + 1 });
      else reading.rows.delete(document);
      if (
        wasOld !== old(document, reading.rows.get(document)) ||
        JSON.stringify(before?.rows ?? null) !== JSON.stringify(rows)
      )
        changed(name, document);
      return null;
    },
  };
}
