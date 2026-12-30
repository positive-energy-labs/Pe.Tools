import {
  canonicalRouteInput,
  proposalsSchema,
  SPACE_PROPOSALS_ROUTE,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { makeAlternativeReader } from "../history/alternative-reader.ts";
import { parseRow } from "../history/alternative-rows.ts";
import { Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

export type Proposals = z.infer<typeof proposalsSchema>;

const matchesDocument = (doc: Proposals, document: DocumentKey) =>
  doc.edits.every((e) => e.kind === "add" || e.subject.placement.hostDocumentKey === document);

export function validateProposals(doc: unknown, document: DocumentKey) {
  const parsed = proposalsSchema.safeParse(doc);
  if (!parsed.success)
    return new Refused({
      next: { kind: "again" },
      problem: "work.invalid",
      status: 422,
      message: z.prettifyError(parsed.error),
    });
  return matchesDocument(parsed.data, document)
    ? null
    : new Refused({
        next: { kind: "again" },
        problem: "selection.document-mismatch",
        status: 409,
        message: "A proposal targets another document.",
      });
}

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
          next: { kind: "again" },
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
            next: { kind: "again" },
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
        ? new Refused({
            next: { kind: "again" },
            problem: e.problem,
            status: 409,
            message: e.message,
          })
        : e,
    ),
  );
});
