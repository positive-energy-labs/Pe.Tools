import type { CalcInputs } from "./model.ts";
import type { FansCalcEdits } from "@pe/ducts-contract/product/fans";
import { delivers } from "@pe/ducts-domain/fans/calc/calc-breakdown";
import { AttentionDocument, mention, useAttention } from "@pe/web-kernel/attention";
import { ElementText } from "../../subject-text.tsx";
import { useContext, useState } from "react";
import { pressure, type Detail } from "./model.ts";
import { ROOM_FLOW } from "@pe/ducts-domain/room-terminals";
import { useHint } from "@pe/ui/overlay";
import { CalcCell } from "./calc-cell.tsx";

type Ws = Detail<"worksheet">;
type Side = "supply" | "return";
type Run = Ws["supply"]["runs"][number];
type Section = Ws["supply"]["sections"][number];

const ft = (v: number) => v.toFixed(0);

const missing = (ws: Ws, legIds: readonly string[]) => {
  const legs = legIds.map((id) => ws.legs[id]);
  if (legs.some((l) => l?.flowCfm == null)) return "no flow";
  return legs.some((l) => l?.lossInWg == null) ? "unpriced" : null;
};

export function branchesKnown(runs: readonly Pick<Run, "end" | "complete">[]): string {
  const branches = runs.filter((r) => delivers(r.end));
  return `${branches.filter((r) => r.complete).length} of ${branches.length} branches known`;
}

export interface CalcBreakdownEditing {
  inputs: CalcInputs | null;
  subjectFor?: (id: number) => string;
  changeInputs: (edits: FansCalcEdits) => void;
  busy: boolean;
}

function derivedFlowSource(flowSource: string | null): string {
  if (flowSource && /\bsibling\b/.test(flowSource)) return "consumers";
  if (flowSource && /\bbalance\b/.test(flowSource)) return "balance";
  return "derived";
}

function CfmCell({ run, ws, editing }: { run: Run; ws: Ws; editing: CalcBreakdownEditing }) {
  if (run.end.kind !== "terminal" || !editing.inputs || !editing.subjectFor)
    return <span className={CFM}>{run.cfm ?? "—"}</span>;
  const id = String(run.end.elementId);
  const subject = editing.subjectFor(run.end.elementId);
  const resolved = editing.inputs.terminals[id]?.cfm;
  const room = resolved?.ref?.startsWith(ROOM_FLOW);
  const typed = resolved?.source === "Work" && !room;
  const stated = resolved?.value != null;
  const carried = !stated && run.cfm != null;
  const flowSource = ws.legs[run.legIds.at(-1) ?? ""]?.flowSource ?? null;
  return (
    <>
      <CalcCell
        label={`design cfm at ${id}`}
        value={resolved?.value ?? null}
        unit="cfm"
        digits={0}
        source={room ? "room" : (resolved?.source ?? "none")}
        refusal={editing.busy ? "Wait for the current read" : null}
        clearable={typed}
        className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-1"
        onValue={(value) => editing.changeInputs({ flows: { [subject]: value ?? null } })}
      />
      {carried && (
        <span {...useHint(flowSource)} className="text-small text-ink-2">
          {run.cfm} cfm computed ? {derivedFlowSource(flowSource)}
        </span>
      )}
    </>
  );
}
const fpm = (v: number | null) => (v == null ? "—" : v.toFixed(0));
const CFM = "font-mono block w-18 text-right";
const ROW =
  "grid grid-cols-[0.75rem_9.5rem_2.25rem_3rem_3rem_2.25rem] items-center gap-x-1.5 py-0.5 @[32rem]:grid-cols-[0.75rem_minmax(8rem,1fr)_10rem_2.25rem_3rem_3rem_2.25rem]";
const NAME = "order-first col-span-full min-w-0 truncate @[32rem]:order-none @[32rem]:col-span-1";

const END_WORD: Record<Run["end"]["kind"], string> = {
  terminal: "",
  "open-end": "open end",
  "roster-fan-port": "fan",
  "joins-other-fan": "joins",
  "sibling-fan": "sibling",
};

function sideCaption(runs: readonly Pick<Run, "end">[]): string {
  const rest = new Map<string, number>();
  for (const r of runs)
    if (!delivers(r.end)) rest.set(END_WORD[r.end.kind], (rest.get(END_WORD[r.end.kind]) ?? 0) + 1);
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [
    count(runs.filter((r) => delivers(r.end)).length, "run"),
    ...[...rest].map(([word, n]) => count(n, word)),
  ].join(" · ");
}

function EndName({ run }: { run: Run }) {
  const end = run.end;
  if (end.kind === "terminal")
    return <ElementText text={[{ id: end.elementId, connector: end.connector }]} />;
  return (
    <span className="text-ink-2">
      {END_WORD[end.kind]}
      {!end.fan && (
        <>
          {" "}
          <ElementText text={[{ id: end.elementId, connector: end.connector }]} />
        </>
      )}
      {end.fan && (
        <>
          {" "}
          <ElementText text={[{ id: end.fan.unitId }]} />
        </>
      )}
    </span>
  );
}

function SectionRows({ ws, run, side, doc }: { ws: Ws; run: Run; side: Side; doc: string }) {
  const byId = new Map(ws[side].sections.map((s) => [s.id, s]));
  let cumulative = 0;
  let whole = true;

  return (
    <>
      {run.sectionIds.map((id) => {
        const s = byId.get(id) as Section;
        const complete = missing(ws, s.legIds) == null;
        cumulative += s.knownInWg;
        whole &&= complete;
        const first = ws.legs[s.legIds[0]!]!;
        return (
          <div
            key={id}
            role="row"
            className={`${ROW} text-small`}
            data-section={id}
            {...mention({ doc, key: `section:${id}` })}
          >
            <span className="font-mono text-ink-2">
              {s.runIds.length > 1 ? `×${s.runIds.length}` : ""}
            </span>
            <span className={`${NAME} pl-4`}>
              <ElementText text={[{ id: first.elementId }]} />
              <span className="text-ink-2">
                {" "}
                · {s.legIds.length} legs{s.unpricedLegs ? ` · ${s.unpricedLegs} unpriced` : ""}
              </span>
            </span>
            <span className={CFM}>{s.cfm ?? "—"}</span>
            <span className="font-mono text-right">{complete ? ft(s.telFt) : ""}</span>
            <span className="font-mono text-right">{complete ? pressure(s.knownInWg) : ""}</span>
            <span className="font-mono text-right text-ink-2">
              {whole ? pressure(cumulative) : ""}
            </span>
            <span
              className="font-mono text-right"
              data-tone={s.overLegIds.length ? "alarm" : undefined}
            >
              {fpm(s.maxFpm)}
            </span>
          </div>
        );
      })}
    </>
  );
}

function SideTable({
  ws,
  side,
  doc,
  editing,
}: {
  ws: Ws;
  side: Side;
  doc: string;
  editing: CalcBreakdownEditing;
}) {
  const { runs, worstKnownInWg } = ws[side];
  const selected = useAttention(doc).selected;
  const picked = new Set(
    [...selected].filter((k) => k.startsWith("section:")).map((k) => k.slice(8)),
  );
  const holds = (run: Run) => run.sectionIds.some((id) => picked.has(id));
  const opener = runs.find((r) => r.critical && holds(r)) ?? runs.find(holds);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(runs.filter((r) => r.critical).map((r) => r.id)),
  );
  const limit = side === "supply" ? ws.limits.supplyFpm : ws.limits.returnFpm;

  if (!runs.length) return null;
  return (
    <section
      aria-label={`${side} worksheet`}
      data-calc-breakdown={side}
      className="flex min-w-0 flex-col"
    >
      <header className="flex items-baseline gap-3">
        <h3 className="text-head">{side}</h3>
        <span className="text-small font-mono text-ink-2" data-calc-breakdown-caption={side}>
          {sideCaption(runs)} · {branchesKnown(runs)}
          {worstKnownInWg != null && ` · worst known ${pressure(worstKnownInWg)} in-wg`} · over{" "}
          {limit} fpm ({side === "supply" ? ws.limits.supplySource : ws.limits.returnSource})
        </span>
      </header>
      <div role="table" className="@container min-w-0 overflow-x-auto">
        <div className="min-w-92">
          <div role="row" className={`${ROW} text-small text-ink-2`}>
            <span />
            <span className={NAME}>run to</span>
            <span className="block w-18 text-right">cfm</span>
            <span className="text-right">TEL</span>
            <span className="text-right">loss</span>
            <span className="text-right">resid.</span>
            <span className="text-right">fpm</span>
          </div>
          {runs.map((run) => {
            const isOpen = open.has(run.id) || run === opener;
            return (
              <div key={run.id}>
                <div
                  role="row"
                  className={`${ROW} cursor-pointer`}
                  data-run={run.id}
                  data-critical={run.critical ? "" : undefined}
                  data-marked={picked.size && holds(run) && run !== opener ? "" : undefined}
                  {...mention({ doc, key: `run:${run.id}` })}
                  onClick={() =>
                    setOpen((s) => {
                      const next = new Set(s);
                      if (next.has(run.id)) next.delete(run.id);
                      else next.add(run.id);
                      return next;
                    })
                  }
                >
                  <span className="font-mono">
                    {run.critical ? "◆" : run.end.kind === "terminal" ? "○" : "·"}
                  </span>
                  <span className={NAME}>
                    <EndName run={run} />
                    {!run.complete && (
                      <span className="text-small text-ink-2">
                        {" "}
                        · {missing(ws, run.legIds) ?? "incomplete"}
                      </span>
                    )}
                  </span>
                  <CfmCell run={run} ws={ws} editing={editing} />
                  <span className="font-mono text-right">{run.complete ? ft(run.telFt) : ""}</span>
                  <span className="font-mono text-right">
                    {run.complete ? pressure(run.knownInWg) : ""}
                  </span>
                  <span className="font-mono text-right">
                    {run.residualInWg == null ? "" : pressure(run.residualInWg)}
                  </span>
                  <span
                    className="font-mono text-right"
                    data-tone={run.overLegIds.length ? "alarm" : undefined}
                  >
                    {fpm(run.maxFpm)}
                  </span>
                </div>
                {isOpen && <SectionRows ws={ws} run={run} side={side} doc={doc} />}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function CalcBreakdown({ ws, editing }: { ws: Ws | null; editing: CalcBreakdownEditing }) {
  const doc = useContext(AttentionDocument) ?? "";
  if (!ws) return <p className="text-small text-ink-2">Reading the calcBreakdown…</p>;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-calc-breakdown="">
      <SideTable key={`${ws.basis}:supply`} ws={ws} side="supply" doc={doc} editing={editing} />
      <SideTable key={`${ws.basis}:return`} ws={ws} side="return" doc={doc} editing={editing} />
    </div>
  );
}
