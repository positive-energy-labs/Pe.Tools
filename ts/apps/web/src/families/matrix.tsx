import { PreviewAction } from "@pe/kit/lang/write-action";
import { refuse } from "#/route/refusal";
import { useMemo, useRef, useState } from "react";
import { familyCellAddress } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { ButtonGroup } from "@pe/kit/lang/button";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import type { FamiliesDrawContext } from "./route";
import { TypeGrid } from "./pivot-grid";
import { useCellCollection } from "@pe/kit/lang/cell";
import { useMeasuredParse } from "#/host/measured-parse";
import { joinRows } from "./families-matrix";
export function FamiliesMatrix({ ctx }: { ctx: FamiliesDrawContext }) {
  const [failure, setFailure] = useState<string | null>(null);
  // A scope pick is an async Work write; Read binds the Work revision, so a Read pressed before the
  // pick lands sends the old revision and is refused stale (live 2026-12-08: 108 ms, r5 -> r6).
  const [scoping, setScoping] = useState(false);
  const run = async (id: "read" | "stop", input?: unknown) => {
    try {
      setFailure(null);
      await ctx.verb(id).run(input);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };
  const scroller = useRef<HTMLDivElement>(null);
  const data = ctx.value.value;
  const work = ctx.cells.doc;
  const shown = data?.observation;
  const rows = useMemo(() => (data ? joinRows(data.rows, data.facts) : []), [data]);
  const params = data?.params ?? [];
  const pivot = { pivotRows: data?.pivotRows ?? [], pivotFamilies: data?.pivotFamilies ?? [] };
  const scope = ctx.target?.kind === "document" ? { documentKey: ctx.target.key } : undefined;
  const parse = useMeasuredParse(shown, scope);
  const filter = work?.scope.edit?.value ?? {
    categoryNames: [],
    familyNames: [],
    placementScope: "AllLoaded" as const,
  };
  const scopeCell = ctx.cells.at(["scope"]);
  const catalog = data?.catalog.families ?? [];
  const categories = data?.categories ?? [];
  const choices = [
    ...categories.map((name) => ({ key: `c:${name}`, name, group: "Categories" as const })),
    ...catalog.map((family) => ({
      key: `f:${family.familyId}`,
      name: family.familyName,
      group: "Families" as const,
    })),
  ];
  const live = useCellCollection(work?.cells ?? {}, (key) => ctx.cells.at(["cells", key]));
  const focus = ctx.page.read().focus;
  let landed: { row: number; col: number; n: number } | null = null;
  if (focus) {
    const address = familyCellAddress(focus);
    landed = {
      row: pivot.pivotRows.findIndex((r) => r.name === address.parameter),
      col: rows.findIndex(
        (r) => r.familyName === address.familyName && r.typeName === address.typeName,
      ),
      n: 1,
    };
  }
  return (
    <>
      <div role="group" aria-label="Family scope" className="flex flex-col">
        {scopeCell.refusal && (
          <OutcomeLine kind="refused" label="Family scope unavailable" says={scopeCell.refusal} />
        )}
        {/* One kit command list, one row anatomy (P1, N3): categories then families, searchable. */}
        <Command<CommandItem & { group: "Categories" | "Families"; name: string }>
          label="Family scope choices"
          placeholder="search categories and families…"
          empty="no categories or families read yet"
          groups={[
            {
              key: "Categories",
              label: "Categories",
              items: choices
                .filter((c) => c.group === "Categories")
                .map((c) => ({
                  value: c.key,
                  label: c.name,
                  name: c.name,
                  group: c.group,
                  refusal: scopeCell.refusal,
                })),
            },
            {
              key: "Families",
              label: "Families",
              items: choices
                .filter((c) => c.group === "Families")
                .map((c) => ({
                  value: c.key,
                  label: c.name,
                  name: c.name,
                  group: c.group,
                  refusal: scopeCell.refusal,
                })),
            },
          ]}
          onPick={(choice) => {
            setScoping(true);
            void scopeCell
              .stage(
                choice.group === "Categories"
                  ? { ...filter, categoryNames: [choice.name], familyNames: [] }
                  : {
                      ...filter,
                      categoryNames: [...filter.categoryNames],
                      familyNames: [choice.name],
                    },
                { label: "Choose families" },
              )
              .then((refused) => refused && setFailure(refused.message))
              .catch((error) => setFailure(error instanceof Error ? error.message : String(error)))
              .finally(() => setScoping(false));
          }}
        />
      </div>
      {/* One verb shape (P1): the plain action button is framed (ledger 2026-10-12), like the plan
          press beside it; bare words beside a box read as two kinds of thing. */}
      <ButtonGroup label="Family verbs">
        <Button
          label="Read families"
          refusal={scoping ? "Saving the family scope" : null}
          onClick={() => {
            const readId = crypto.randomUUID();
            ctx.page.pose({ readId });
            void run("read", { readId });
          }}
        >
          Read families
        </Button>
        <Button label="Stop family read" onClick={() => run("stop")}>
          Stop
        </Button>
        <PreviewAction handle={ctx.verb("apply")} label="Apply families" />
      </ButtonGroup>
      {shown?.progress && shown.progress.state !== "complete" && (
        <OutcomeLine
          kind={shown.progress.state === "failed" ? "error" : "advisory"}
          label="Family read"
          says={[
            shown.progress.phase,
            shown.progress.total ? `${shown.progress.completed}/${shown.progress.total}` : null,
            shown.progress.message,
          ]
            .filter(Boolean)
            .join(" - ")}
        />
      )}
      {(data?.outcomes ?? []).map((outcome) => (
        <OutcomeLine
          key={outcome.id}
          kind={outcome.kind}
          label="Family receipt"
          says={outcome.message}
        />
      ))}
      {failure && <OutcomeLine kind="error" label="Families" says={failure} />}
      <TypeGrid
        rows={pivot.pivotRows}
        types={rows}
        families={pivot.pivotFamilies}
        scroller={scroller}
        landed={landed}
        edit={{
          live,
          params: new Map(params.map((p) => [p.key, p])),
          readOnly: ctx.cells.state.state !== "ready" || !!data?.editRefusal,
          parse,
          propose: async (address, value, current) => {
            const result = await ctx.cells.edit(
              { address, value, current },
              {
                label: `${address.familyName} / ${address.typeName} / ${address.parameter} to ${value.value}`,
              },
            );
            return result ? refuse("not-ready", result.message) : null;
          },
        }}
      />
    </>
  );
}
