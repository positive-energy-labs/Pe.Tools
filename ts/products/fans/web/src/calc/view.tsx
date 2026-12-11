import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { cellSource, espWord } from "@pe/host-contracts/agent/slots";
/**
 * The fan sheet view of /ducts (`?stage=sheet`, the head's "Pricing fans" stage; protoui rounds 1 to 3, 2026-10-28, variant A "Ledger"
 * promoted): pane bodies for the kernel's graph layout, using the house `ListView`. The
 * roster and the inputs fold share one full-height sidebar; the picture sits over the tier ledger on
 * the right, each in its own resizable pane. The ledger is ONE scroll with every tier's items
 * grouped taken / accept / preview, counts in each group header, one batch verb per group that runs
 * every live closer (`kind="commit"` when live).
 */
import { List, Table, useCollection, type Node } from "@pe/ui/list";
import { useHint } from "@pe/ui/overlay";
import { Button, Empty } from "@pe/ui/write";
import { Fragment, useMemo } from "react";
import { BlockerRow } from "./blocker-row.tsx";
import { settled } from "./calc-cell.tsx";
import type { Closer } from "./closer.ts";
import { fanLabel, pressure, stableFanKey, type FanPort } from "@pe/ducts-web/calc/model";
import {
  isConsequence,
  presentIds,
  tierOf,
  TIERS,
  tierTone,
  type CalcBlocker,
  type Tier,
} from "./tiers.ts";
import type { LedgerProps, RosterProps } from "./types.ts";
import { branchesKnown, CalcBreakdown } from "./calc-breakdown-table.tsx";

const rosterState = (row: FanPort) =>
  row.complete
    ? `ESP ${pressure(row.requiredEspInWg)} in-wg ${espWord(true)}`
    : espWord(row.complete);
const FIELDS = [
  { id: "name", label: "Fan", of: (fan: FanPort) => fan.mark },
  { id: "kind", label: "Kind", of: (fan: FanPort) => fan.kind },
  { id: "state", label: "ESP", of: rosterState },
];

export function Roster({ props }: { props: RosterProps }) {
  const subject = useAdmittedSubject();
  const elements = useElementIndex();
  const wait = props.busy || props.loading ? "Wait for the current read" : null;
  // A blank firm tag falls back to the unit's Mark or family.
  const nameOf = props.nameOf;
  const named = useMemo(
    () => props.roster.map((fan) => ({ ...fan, mark: fan.mark || nameOf(fan.unitId) })),
    [props.roster, nameOf],
  );
  const nodes = useMemo(
    () => named.map((fan): Node<FanPort> => ({ key: stableFanKey(fan), item: fan })),
    [named],
  );
  const address = props.address;
  const selected = useMemo(() => new Set(props.picked), [props.picked]);
  const of = useCollection({
    nodes,
    text: (fan) => [fan.mark, fan.kind, fan.side, fan.portIndex, fan.unitId].join(" "),
    fields: FIELDS,
    query: address?.search,
    onQuery: (search) => address?.onChange(search, address.sort),
    sort: address?.sort === "name" ? { field: "name", dir: "asc" } : null,
    onSort: (sort) =>
      address?.onChange(address.search, sort?.field === "name" && sort.dir === "asc" ? "name" : ""),
    selection: "many",
    selected,
    onPick: (key) => props.open(named.find((fan) => stableFanKey(fan) === key)!),
    refused: (fan) => subject?.toggleRefusal(stableFanKey(fan)) ?? wait,
    // A row is its fan's Revit element: hover lights it here and in the picture (attention).
    subject: (fan) => elements.keyOf(fan.unitId) ?? "",
  });
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 p-1">
        <span className="text-small">
          {props.roster.length} fan ports / {props.picked?.length ?? 0} open
        </span>
        <span className="flex gap-1">
          <Button label="All fans" onPress={() => subject?.all()}>
            All
          </Button>
          <Button label="Clear fans" onPress={() => subject?.clear()}>
            Clear
          </Button>
        </span>
      </div>
      <Table
        of={of}
        label="fans"
        search={{ label: "Search fans", placeholder: "Mark or kind" }}
        columns={[
          { field: "name", cell: (fan) => fanLabel(fan, named) },
          { field: "kind", cell: (fan) => fan.kind, width: "10ch" },
          {
            field: "state",
            // Incomplete is partial work with open blockers, not calm: caution's own word ("partial").
            cell: (fan) => (
              <span
                className="font-mono text-small"
                data-tone={
                  fan.complete === false || (fan.blockerCount ?? 0) > 0 ? "caution" : undefined
                }
              >
                {rosterState(fan)}
                {fan.blockerCount == null ? "" : ` · ${fan.blockerCount} open`}
              </span>
            ),
          },
        ]}
        // F4: the box stays at zero ports; the story sits under the column heads.
        empty={
          <Empty story="scope" exit="Read a model with air movers">
            No fan ports on the roster
          </Empty>
        }
      />
    </>
  );
}

function Sides({ props }: { props: LedgerProps }) {
  const totals = props.sheet?.overview.totals;
  const fan = props.sheet?.overview.fan;
  if (!fan || !totals)
    return props.busy || props.loading ? null : (
      <p className="text-small text-ink-2">No fan open.</p>
    );
  const currentEsp = props.inputs?.units[String(fan.unitId)]?.esp;
  const ws = props.sheet?.calcBreakdown;
  // One aligned overview: the required ESP line, then a side per row with fixed numeric columns,
  return (
    <section aria-label="Required ESP" className="flex flex-col gap-1" data-sheet-esp="">
      <h3 className="text-head">
        {fan.mark} · port {fan.portIndex}
      </h3>
      {fan.directionMismatch && <p data-tone="caution">{fan.directionMismatch.evidence}</p>}
      <div className="text-small grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
        <span className="text-ink-2">required ESP</span>
        <span className="font-mono truncate">
          {totals.requiredEspInWg == null ? (
            <span className="text-ink-2">— needs two complete sides</span>
          ) : (
            `${pressure(totals.requiredEspInWg)} in-wg ${espWord(true)}`
          )}
          {totals.requiredEspAssumedInWg != null &&
            ` · with assumptions ${pressure(totals.requiredEspAssumedInWg)} ${espWord(true)}`}
        </span>
        {/* The resolver includes staged Work; a Read plan cannot claim a native write. */}
        {/* Rated ESP is only ever a stated value (P-030, P-033c): unstated, the row says so and shows no number. */}
        <span className="text-ink-2">
          {currentEsp?.value == null ? "rated unknown" : `rated (${currentEsp.source})`}
        </span>
        <span className="font-mono">{pressure(currentEsp?.value ?? null)}</span>
      </div>
      {/* L3: one line per cell, ellipsized at the last second; heads never break mid-word. */}
      <div className="text-small grid grid-cols-[4rem_auto_repeat(2,minmax(0,6rem))] gap-x-3 [&_span]:truncate">
        <span className="contents">
          <span />
          <span />
          <span className="text-right text-ink-2">worst in-wg</span>
          <span className="text-right text-ink-2">allowance</span>
        </span>
        {(["supply", "return"] as const).map((side) => (
          <span key={side} className="contents" data-side={side}>
            <span>{side}</span>
            {/* F1: a side counts its known branches and names a worst only over complete ones. */}
            <span className={totals[side].worstPath != null ? "" : "text-ink-2"}>
              {ws
                ? branchesKnown(ws[side].runs)
                : totals[side].worstPath != null
                  ? "priced"
                  : "incomplete"}
            </span>
            <span className="font-mono text-right">
              {pressure(totals[side].worstPath ?? ws?.[side].worstKnownInWg)}
              {totals[side].worstPath != null && ` ${espWord(true)}`}
              {totals[side].worstPath == null && ws?.[side].worstKnownInWg != null && (
                <span data-tone="caution"> {espWord(false)}</span>
              )}
            </span>
            <span className="font-mono text-right">
              {pressure(props.inputs?.criteria.allowanceInWg[side].value ?? null)}{" "}
              <span
                {...useHint(props.inputs?.criteria.allowanceInWg[side].ref)}
                className="text-small text-ink-2"
                data-input-source={
                  props.inputs
                    ? cellSource(props.inputs.criteria.allowanceInWg[side].source)
                    : "none"
                }
              >
                {props.inputs
                  ? cellSource(props.inputs.criteria.allowanceInWg[side].source)
                  : "none"}
              </span>
            </span>
          </span>
        ))}
      </div>
    </section>
  );
}

function TierGroup({
  tier,
  blockers,
  consequencesOf,
  props,
}: {
  tier: Tier;
  /** The tier's cause rows; R-B consequences arrive through `consequencesOf`, never as rows of their own. */
  blockers: readonly CalcBlocker[];
  consequencesOf: (id: string) => readonly CalcBlocker[];
  props: LedgerProps;
}) {
  // The batch runs each row's closer with no typed value: the firm shim for drops, the pair for
  const closers: Closer[] = blockers.map((b) => props.closerOf(b, null));
  const live = closers.filter((c) => c.refusal == null);
  const batch =
    props.busy || props.loading
      ? "Wait for the current read"
      : live.length > 0
        ? null
        : (closers.find((c) => c.refusal)?.refusal ?? "Nothing to close");
  const verb = tier === "preview" ? "heal" : "accept";
  const takenNodes = useMemo(
    () => props.taken.map((text) => ({ key: text, item: text })),
    [props.taken],
  );
  const taken = useCollection({ nodes: takenNodes, text: (text) => text, onPick: () => {} });
  const count = tier === "taken" ? props.taken.length : blockers.length;
  return (
    <section
      aria-label={`${tier} tier`}
      data-tier-group={tier}
      className={tier === "taken" ? "col-span-full flex flex-col gap-1" : "flex flex-col gap-1"}
    >
      <header className="flex items-baseline gap-3">
        <h3 className="text-head" data-tone={tierTone(tier)}>
          {tier} · {count}
        </h3>
        {tier !== "taken" && blockers.length > 0 && (
          <Button
            kind={batch ? "framed" : "commit"}
            label={`${verb} all ${live.length} ${tier} blockers`}
            refusal={batch}
            name={`--pe.fans.${verb}-all`}
            act={async () =>
              (await settled(props.closeMany(live))) ?? {
                kind: "ok",
                text: `${verb === "heal" ? "healed" : "accepted"} ${live.length}`,
              }
            }
          >
            {verb} all {live.length}
            {live.length < blockers.length ? ` of ${blockers.length}` : ""}
          </Button>
        )}
      </header>
      {tier === "taken" ? (
        <List
          of={taken}
          label="Taken assumptions"
          row={(text) => ({ title: text })}
          empty={
            <Empty story="scope" exit="Review the remaining blockers">
              nothing taken silently
            </Empty>
          }
        />
      ) : (
        <div role="table">
          {blockers.map((blocker) => (
            <Fragment key={blocker.id}>
              <BlockerRow
                blocker={blocker}
                focused={props.focusedBlocker === blocker.id}
                closerOf={props.closerOf}
                onClose={props.close}
                onFocus={props.focusBlocker}
              />
              {consequencesOf(blocker.id).map((effect) => (
                <BlockerRow
                  key={effect.id}
                  blocker={effect}
                  consequence
                  focused={props.focusedBlocker === effect.id}
                  closerOf={props.closerOf}
                  onClose={props.close}
                  onFocus={props.focusBlocker}
                />
              ))}
            </Fragment>
          ))}
        </div>
      )}
    </section>
  );
}

export function Ledger({ props }: { props: LedgerProps }) {
  // R-B: consequence rows nest under their cause; only cause rows take a tier and a verb.
  const present = presentIds(props.blockers);
  const causes = props.blockers.filter((b) => !isConsequence(b, present));
  const consequencesOf = (id: string) => props.blockers.filter((b) => b.causedBy === id);
  return (
    <div className="flex flex-col gap-3 p-2" data-calc-ledger="">
      {props.error && (
        <p role="alert" data-tone="caution">
          {props.error}
        </p>
      )}
      {(props.busy || props.loading) && (
        <p role="status">{props.loading ? "reading roster…" : "computing…"}</p>
      )}
      <Sides props={props} />
      {/* The worksheet is the body (ducts LEDGER 2026-10-29); the tiers below are the gaps to close. */}
      {props.sheet && (
        <CalcBreakdown
          ws={props.sheet.calcBreakdown}
          editing={{
            inputs: props.inputs,
            subjectFor: props.subjectFor,
            changeInputs: props.changeInputs,
            busy: props.busy,
          }}
        />
      )}
      {props.sheet && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))] items-start gap-3">
          {TIERS.map((tier) => (
            <TierGroup
              key={tier}
              tier={tier}
              blockers={causes.filter((b) => tierOf(b) === tier)}
              consequencesOf={consequencesOf}
              props={props}
            />
          ))}
        </div>
      )}
    </div>
  );
}
