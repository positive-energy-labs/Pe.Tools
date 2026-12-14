import { Effect } from "effect";
/**
 * ADR 0030 rules 2, 4 and 8, step 4: one generic `productWorkWrite` over `catalogWorkCommands`, not
 * one adapter per op. `prepare` reads the owner's base through `projectReader` and derives the
 * native request from both, so the seal refuses an apply whose base moved; only apply reaches the
 * write leaf. No retire: catalog Work is the authored source.
 */
import {
  CatalogWorkRefused,
  catalogWorkCommands,
  catalogWorks,
  isRecord,
  native,
  workAdmissionSchema,
  type CatalogWork,
  type Command,
  type WorkPath,
  type WriteBoundaryBinding,
} from "@pe/host-contracts/agent";
import type { RouteStateSpec } from "@pe/host-contracts/agent/route-state";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { Command as CoreCommand, RevitFleet } from "@pe/host-core";
import {
  productRefusal,
  productTry,
  productWorkWrite,
  stepResult,
  type ProductDocumentMark,
} from "@pe/host-internal/product-command";
import type { z } from "zod";
import type { DocumentMarks } from "./document-marks.ts";
import { projectReader } from "./fleet-helpers.ts";

/** The non-UI owner registrations the runtime binds; the Page-less Work a route may later attach to. */
/** The staged-cell paths each owner's Work lets a person or Pea write: one StateCell per path. */
const editable: Record<Owner, readonly WorkPath[]> = {
  "data-tables": [["name"], ["columns", "*"], ["rows", "*", "*"]],
  "parameter-links": [
    ["definitions", "*"],
    ["assignments", "*"],
  ],
};
export const catalogWorkSpecs = Object.fromEntries(
  Object.values(catalogWorks).map((work) => [
    work.owner,
    {
      route: work.owner,
      title: native(work.op).displayName,
      description: native(work.op).description,
      schema: work.schema,
      editable: editable[work.owner as Owner],
    },
  ]),
) as {
  [O in Owner]: RouteStateSpec<(typeof catalogWorks)[O]["schema"]> & {
    editable: readonly WorkPath[];
  };
};

type Owner = keyof typeof catalogWorks;

/** One core command per generated catalog-Work plan and apply entry. */
export function catalogWorkExecutors(
  fleet: RevitFleet["Service"],
  marks?: DocumentMarks,
  documentMark?: ProductDocumentMark,
  definitions: Record<
    string,
    Command & { work: { route: string }; writeBoundary: WriteBoundaryBinding }
  > = catalogWorkCommands as never,
): Record<string, CoreCommand<any, any>> {
  return Object.fromEntries(
    Object.entries(definitions).map(([key, definition]) => {
      const owner = definition.work.route as Owner;
      const work = catalogWorks[owner] as CatalogWork<z.ZodType, unknown>;
      const previewOnly = definition.writeBoundary.phase === "preview";
      const cmd = productWorkWrite(
        { key, input: workAdmissionSchema, writeBoundary: definition.writeBoundary },
        { route: owner, schema: work.schema, editable: [] },
        documentMark,
        Effect.fn("CatalogWork.bind")(function* (ctx) {
          // K3 / ADR 0030 rule 8: governor keeps data-table apply refused until its keyed falsifier is accepted.
          if (owner === "data-tables")
            return yield* productRefusal(
              "Data-table apply stays refused until its keyed falsifier is accepted",
              "catalog.table-base-required",
            );
          const { doc } = ctx.authored as { doc: unknown };
          const reader = yield* projectReader(fleet, ctx.act, marks);
          const observed = yield* reader.read(work.base.op, work.base.input(doc));
          const derived = yield* productTry("catalog.refused", () => {
            try {
              const before = work.base.project(observed, doc);
              const replacement =
                owner === "parameter-links"
                  ? nativeResponseSchema("revit.detail.parameter-links").parse(observed).replacement
                  : undefined;
              const { request, touched } = work.derive(doc, before);
              return { before, replacement, request, touched: [...touched] };
            } catch (error) {
              if (error instanceof CatalogWorkRefused)
                throw productRefusal(error.message, "catalog.refused");
              throw error;
            }
          });
          const previewResult = ctx.preview?.state === "succeeded" ? ctx.preview.result : undefined;
          const previewEvidence = isRecord(previewResult) ? previewResult.evidence : undefined;
          const adoptedReplacement = isRecord(previewEvidence)
            ? previewEvidence.replacement
            : undefined;
          return {
            request: derived.request,
            adoptedReplacement,
            evidence: {
              before: derived.before,
              touched: derived.touched,
              replacement: derived.replacement,
            },
          };
        }),
        previewOnly
          ? undefined
          : (p, opening, step) => {
              const body =
                p.adoptedReplacement && isRecord(p.request)
                  ? { ...p.request, replacement: p.adoptedReplacement }
                  : p.request;
              return step
                .native({
                  key: work.op,
                  sessionId: opening.sessionId,
                  target: opening.act,
                  body,
                })
                .pipe(Effect.flatMap(stepResult));
            },
      );
      return [key, cmd];
    }),
  );
}
