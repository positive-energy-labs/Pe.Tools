/**
 * Which design the person is looking at (ADR 0075, MAP J8): Observed reality, or one exact revision
 * of a named design alternative. The address owns it (`?design=<alternative id>:<revision>`, a root
 * resource parameter retained across links like `?at=`), so a reload or a shared link reopens the
 * same design. This module is its one reader and the one place a Space question is pointed at an
 * alternative: every scene request, sweep and crossing read passes through `designAsk`, never a
 * per-widget override (MAP J10 deletion criterion).
 *
 * An alternative names its own evidence (its base point's sealed captures plus its proposed edits),
 * so a proposed ask carries no `basis`, `observationId` or History point. The host labels every
 * answer it returns; the web shows that label (`selection.origin`) rather than its own request.
 */
import { useSearch } from "@tanstack/react-router";
import { useCallback } from "react";
import type { AnyRouter } from "@tanstack/react-router";
import { navigateAddress, type Visit } from "#/route/url";
import type { SpaceAsk } from "./scene-source";

export type Design =
  | { readonly kind: "observed" }
  | { readonly kind: "proposed"; readonly id: string; readonly revision: number }
  /** The address names a design and a History point together; nothing can be asked for it. */
  | { readonly kind: "refused"; readonly reason: string };
export type ProposedDesign = Extract<Design, { kind: "proposed" }>;

export const OBSERVED: Design = { kind: "observed" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `<uuid>:<revision>` → a proposed design; anything else is not a design. */
export function parseDesign(text: string | null | undefined): ProposedDesign | null {
  const [id, revision, ...rest] = (text ?? "").split(":");
  if (rest.length || !id || !UUID.test(id) || !revision || !/^\d+$/.test(revision)) return null;
  return { kind: "proposed", id: id.toLowerCase(), revision: Number(revision) };
}
export const designParam = (design: ProposedDesign) => `${design.id}:${design.revision}`;

/** The design the address selects. */
export function useDesign(): Design {
  const { design, at } = useSearch({
    strict: false,
    select: (search) => ({
      design: typeof search.design === "string" ? search.design : null,
      at: typeof search.at === "string" ? search.at : null,
    }),
  });
  if (design === null) return OBSERVED;
  const parsed = parseDesign(design);
  if (!parsed)
    return { kind: "refused", reason: `"${design}" names no design alternative revision` };
  if (at !== null)
    return {
      kind: "refused",
      reason: "A design alternative and a History point cannot both be selected",
    };
  return parsed;
}

/** One observed Space question, as a view builds it before a design is applied. */
type ObservedAsk = Omit<SpaceAsk, "alternative">;

/**
 * The one door that points a Space question at the selected design. Observed: unchanged. Proposed:
 * the alternative alone (with its document, so a question about another document is refused by the
 * host); every observed selector is dropped. Refused: nothing is asked.
 */
export function designAsk<Q extends SpaceAsk["question"]>(
  design: Design,
  ask: ObservedAsk & { question: Q },
): (SpaceAsk & { question: Q }) | null {
  if (design.kind === "observed") return ask;
  if (design.kind === "refused") return null;
  const document = ask.documentKey ?? ask.basis?.key;
  return {
    alternative: { id: design.id, revision: design.revision },
    ...(document ? { documentKey: document } : {}),
    question: ask.question,
  };
}

/** A stable identity of the design for cache keys and React keys. */
export const designKey = (design: Design) =>
  design.kind === "proposed" ? designParam(design) : design.kind;

/**
 * Select a design: write it to the address (a History point and comparison leave with it, since an
 * alternative is never read under a point). Observed reality clears the parameter.
 */
export function useSelectDesign(router: AnyRouter, visit: () => Visit) {
  return useCallback(
    (next: Design) =>
      navigateAddress(visit(), router, {
        to: ".",
        search: (previous) => ({
          ...previous,
          design: next.kind === "proposed" ? designParam(next) : undefined,
          ...(next.kind === "proposed" ? { at: undefined, compare: undefined } : {}),
        }),
      }),
    [router, visit],
  );
}
