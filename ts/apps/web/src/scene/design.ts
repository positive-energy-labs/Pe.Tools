import { useSearch } from "@tanstack/react-router";
import { useCallback } from "react";
import type { AnyRouter } from "@tanstack/react-router";
import { navigateAddress, type Visit } from "#/route/url";
import type { SpaceAsk } from "./scene-source";

export type Design =
  | { readonly kind: "observed" }
  | { readonly kind: "proposed"; readonly id: string; readonly revision: number }
  | { readonly kind: "refused"; readonly reason: string };
export type ProposedDesign = Extract<Design, { kind: "proposed" }>;

export const OBSERVED: Design = { kind: "observed" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDesign(text: string | null | undefined): ProposedDesign | null {
  const [id, revision, ...rest] = (text ?? "").split(":");
  if (rest.length || !id || !UUID.test(id) || !revision || !/^\d+$/.test(revision)) return null;
  return { kind: "proposed", id: id.toLowerCase(), revision: Number(revision) };
}
export const designParam = (design: ProposedDesign) => `${design.id}:${design.revision}`;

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

type ObservedAsk = Omit<SpaceAsk, "alternative">;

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

export const designKey = (design: Design) =>
  design.kind === "proposed" ? designParam(design) : design.kind;

export function useSelectDesign(router: AnyRouter, visit: () => Visit) {
  return useCallback(
    (next: Design) =>
      navigateAddress(visit(), router, {
        to: ".",
        search: (previous) => ({
          ...previous,
          design: next.kind === "proposed" ? designParam(next) : undefined,
          ...(next.kind === "proposed" ? { at: undefined } : {}),
        }),
      }),
    [router, visit],
  );
}
