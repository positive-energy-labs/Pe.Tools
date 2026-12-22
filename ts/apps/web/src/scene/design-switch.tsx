import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { alternativeListSchema } from "@pe/host-contracts/agent";
import { Chip, OutcomeLine, Switcher } from "@pe/ui/write";
import type { z } from "zod";
import { peClient } from "#/host/pe-client";
import { useAddressVisit } from "#/route/url";
import {
  designParam,
  OBSERVED,
  parseDesign,
  useDesign,
  useSelectDesign,
  type Design,
} from "./design";

type Drawn =
  | { readonly origin: "observed" }
  | { readonly origin: "proposed"; readonly alternative: { id: string; revision: number } };

function drawnWords(drawn: Drawn, nameOf: (id: string) => string): string {
  switch (drawn.origin) {
    case "observed":
      return "Observed reality";
    case "proposed":
      return proposedWords(nameOf(drawn.alternative.id), drawn.alternative.revision);
    default:
      return drawn satisfies never;
  }
}

type Alternative = z.output<typeof alternativeListSchema>["alternatives"][number];

function useAlternatives(document: string | null) {
  const [state, setState] = useState<{
    document: string;
    alternatives?: readonly Alternative[];
    error?: unknown;
  } | null>(null);
  useEffect(() => {
    if (!document) return;
    let live = true;
    peClient
      .call("alternatives.list", { query: { document } })
      .then((read) => live && setState({ document, alternatives: read.alternatives }))
      .catch((error: unknown) => live && setState({ document, error }));
    return () => {
      live = false;
    };
  }, [document]);
  return state?.document === document ? state : null;
}

const alternativeName = (name: string) =>
  /^alternative\b/i.test(name) ? name : `Alternative ${name}`;

const proposedWords = (name: string, revision: number) =>
  `Proposed · ${alternativeName(name)}, revision ${revision}`;

export function DesignBar(p: {
  document: string | null;
  drawn: Drawn | null;
  refusal?: string | null;
  quiet?: boolean;
}) {
  const router = useRouter();
  const visit = useAddressVisit();
  const design = useDesign();
  const select = useSelectDesign(router, visit);
  const listed = useAlternatives(p.document);
  const alternatives = listed?.alternatives ?? [];
  const nameOf = (id: string) =>
    alternatives.find((a) => a.alternativeId === id)?.name ?? id.slice(0, 8);
  const value = design.kind === "proposed" ? designParam(design) : "observed";
  const options = [
    { value: "observed", label: "Observed reality", hint: "What Revit was read to hold" },
    ...alternatives.map((a) => ({
      value: designParam({ kind: "proposed", id: a.alternativeId, revision: a.latest }),
      label: `${alternativeName(a.name)} · r${a.latest}`,
      hint: `Proposed edits forked from History point ${a.basePointId.slice(0, 8)}`,
    })),
    ...(design.kind === "proposed" &&
    !alternatives.some((a) => a.alternativeId === design.id && a.latest === design.revision)
      ? [
          {
            value,
            label: `${alternativeName(nameOf(design.id))} · r${design.revision}`,
            hint: "The revision this address names",
          },
        ]
      : []),
  ];
  const drawn = p.drawn;
  const label = drawn === null ? null : drawnWords(drawn, nameOf);
  const refusal =
    design.kind === "refused"
      ? design.reason
      : (p.refusal ??
        (listed?.error
          ? `Alternatives unavailable: ${listed.error instanceof Error ? listed.error.message : String(listed.error)}`
          : null));
  if (p.quiet && !alternatives.length && design.kind === "observed" && !refusal) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-2" data-design={value}>
      <Switcher
        label="Design"
        value={value}
        options={options}
        onChange={(next) =>
          void select(next === "observed" ? OBSERVED : (parseDesign(next) as Design))
        }
      />
      <span data-design-drawn={JSON.stringify(drawn)}>
        {label === null ? (
          "Nothing drawn yet"
        ) : drawn?.origin === "proposed" ? (
          <Chip
            dashed
            hint="Unbuilt: edits staged in this alternative, drawn over observed reality"
          >
            {label}
          </Chip>
        ) : (
          label
        )}
      </span>
      {refusal ? <OutcomeLine kind="error" text={refusal} /> : null}
    </div>
  );
}
