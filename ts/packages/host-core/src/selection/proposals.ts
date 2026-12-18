/** Alternative-only Work. Pe.Space decides geometric validity and coverage during replay. */
import {
  canonicalRouteInput,
  documentKeySchema,
  SPACE_PROPOSALS_ROUTE,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { makeAlternativeReader } from "../history/alternative-reader.ts";
import { parseRow } from "../history/alternative-rows.ts";
import { Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

const name = z.string().regex(/\S/);
// SpaceProposals.CanonicalJson omits null members. The host placement is the only one.
const subject = z.strictObject({
  placement: z.strictObject({
    hostDocumentKey: documentKeySchema,
    linkUniqueId: name.nullish().transform((value) => value ?? undefined),
  }),
  uniqueId: name,
});
const xyz = z.tuple([z.number(), z.number(), z.number()]);
const length = z.number().positive();
const run = z.strictObject({
  start: xyz,
  end: xyz,
  profile: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("round"), diameterFt: length }),
    z.strictObject({ kind: z.literal("rect"), widthFt: length, heightFt: length, up: xyz }),
  ]),
});
const box = z.strictObject({
  center: xyz,
  axisX: xyz,
  axisY: xyz,
  axisZ: xyz,
  halfSize: z.tuple([length, length, length]),
});
const shape = z.union([
  z.strictObject({ category: name, run }),
  z.strictObject({ category: name, box }),
]);
const edit = z.discriminatedUnion("kind", [
  z.strictObject({
    id: name,
    kind: z.literal("move"),
    subject,
    delta: z.array(z.number()).length(16),
  }),
  z.strictObject({ id: name, kind: z.literal("remove"), subject }),
  z.strictObject({ id: name, kind: z.literal("replace"), subject, shape }),
  z.strictObject({ id: name, kind: z.literal("add"), shape }),
]);
const proposalsSchema = z.strictObject({ edits: z.array(edit) }).superRefine(({ edits }, ctx) => {
  const ids = new Set<string>();
  const targets = new Set<string>();
  for (const [i, entry] of edits.entries()) {
    if (ids.has(entry.id))
      ctx.addIssue({
        code: "custom",
        path: ["edits", i, "id"],
        message: "Each edit needs a distinct id",
      });
    ids.add(entry.id);
    if (entry.kind === "add") continue;
    const target = canonicalRouteInput(entry.subject);
    if (targets.has(target))
      ctx.addIssue({
        code: "custom",
        path: ["edits", i, "subject"],
        message: "Only one edit may target a placed subject",
      });
    targets.add(target);
  }
});
export { proposalsSchema };
export type Proposals = z.infer<typeof proposalsSchema>;

const matchesDocument = (doc: Proposals, document: DocumentKey) =>
  doc.edits.every((e) => e.kind === "add" || e.subject.placement.hostDocumentKey === document);

export function validateProposals(doc: unknown, document: DocumentKey) {
  const parsed = proposalsSchema.safeParse(doc);
  if (!parsed.success)
    return new Refused({
      problem: "work.invalid",
      status: 422,
      message: z.prettifyError(parsed.error),
    });
  return matchesDocument(parsed.data, document)
    ? null
    : new Refused({
        problem: "selection.document-mismatch",
        status: 409,
        message: "A proposal targets another document.",
      });
}

/** Read just the named revision's proposal bytes. An unreadable document never means no edits. */
export const makeProposalReader = Effect.gen(function* () {
  const store = yield* makeAlternativeReader;
  return Effect.fn("Selection.proposals")(
    function* (
      { id, revision }: { readonly id: string; readonly revision: number },
      document: DocumentKey | null,
    ) {
      const head = yield* store.loadHead(id);
      if (document !== null && head.document !== document)
        return yield* new Refused({
          problem: "selection.document-mismatch",
          status: 409,
          message: "The alternative is of another document.",
        });
      const rev = yield* store.loadRevision(head, revision);
      const ref = rev.work.find(({ key }) => key.route === SPACE_PROPOSALS_ROUTE);
      let proposals: Proposals | null = null;
      if (ref) {
        const content = yield* store.fetch(ref.sha256);
        const doc =
          content.kind === "verified"
            ? parseRow(proposalsSchema, new TextDecoder().decode(content.bytes))
            : null;
        if (
          !doc ||
          ref.key.binding !== "document" ||
          ref.key.target !== head.document ||
          !matchesDocument(doc, head.document)
        )
          return yield* new Refused({
            problem: "alternative.gap",
            status: 409,
            message: "The alternative’s spatial proposals cannot be read.",
          });
        if (doc.edits.length) proposals = doc;
      }
      const proposalsSha256 = proposals ? sha256Hex(canonicalRouteInput(proposals)) : null;
      return {
        point: head.basePointId,
        document: head.document,
        proposals,
        alternative: { id, revision, proposalsSha256 },
      };
    },
    Effect.mapError((e) =>
      e.problem === "alternative.unknown"
        ? new Refused({ problem: e.problem, status: 409, message: e.message })
        : e,
    ),
  );
});
