/**
 * Compare (MAP J10): two sides of one document, each ONE explicit selection the address names
 * (`?left=` / `?right=`), resolved by ONE `decision.compare` call, the owner Pea calls too. The view
 * draws that answer's actual Work values and measurements; it overrides nothing per widget and never
 * reads live state for a point or an alternative. `?sweep=<pin>` asks the pinned crossing's own sweep
 * offline on both sides, through the same call.
 */
import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { z } from "zod";
import { historyListSchema, type DocumentKey } from "@pe/host-contracts/agent";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuTrigger,
} from "@pe/ui/tactile";
import { Button, OutcomeLine } from "@pe/ui/write";
import { explicitPeClient } from "#/host/pe-client";
import { commitAddress, rawQuery, useAddressVisit } from "#/route/url";
import { MeasureTable, SideHeading, sweepCaption, WorkTables } from "./compare-tables";
import {
  callExplicit,
  parseSide,
  pinOf,
  pinSweep,
  sideParam,
  type CompareRequest,
  type CompareResult,
  type CompareSide,
} from "./decision";
import { historyRequest } from "./history";

type Option = { value: string; label: string };
type Choices = { points: Option[]; alternatives: Option[]; error: string | null };

const alternativeName = (name: string) =>
  /^alternative\b/i.test(name) ? name : `Alternative ${name}`;

/** Every side this document can show: today, each History point, each alternative revision. */
function useChoices(document: DocumentKey | null): Choices | null {
  const [choices, setChoices] = useState<{ document: string; value: Choices } | null>(null);
  useEffect(() => {
    if (!document) return;
    let live = true;
    const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
    void Promise.all([
      historyRequest(`?document=${encodeURIComponent(document)}`)
        .then((raw) => ({ points: historyListSchema.parse(raw).points, error: null }))
        .catch((e: unknown) => ({ points: [], error: `History points unavailable: ${said(e)}` })),
      explicitPeClient
        .call("alternatives.list", { query: { document } })
        .then((read) => ({ alternatives: read.alternatives, error: null }))
        .catch((e: unknown) => ({
          alternatives: [],
          error: `Alternatives unavailable: ${said(e)}`,
        })),
    ]).then(([p, a]) => {
      if (!live) return;
      setChoices({
        document,
        value: {
          points: p.points.map((point) => ({
            value: sideParam({ kind: "point", pointId: point.id }),
            label: `History point · ${new Date(point.at).toLocaleString()} · ${point.id.slice(0, 8)}`,
          })),
          alternatives: a.alternatives.flatMap((alt) =>
            Array.from({ length: alt.latest + 1 }, (_, revision) => ({
              value: sideParam({
                kind: "alternative",
                alternativeId: alt.alternativeId,
                revision,
              }),
              label: `${alternativeName(alt.name)} · r${revision}${revision === alt.latest ? " (latest)" : ""}`,
            })).reverse(),
          ),
          error: p.error ?? a.error,
        },
      });
    });
    return () => {
      live = false;
    };
  }, [document]);
  return choices?.document === document ? choices.value : null;
}

type Loaded = { key: string; request?: CompareRequest; result?: CompareResult; error?: string };

/** The one answer for these two sides (and the pinned sweep, when one is asked). */
function useComparison(
  document: DocumentKey,
  leftSide: string,
  rightSide: string,
  sweep: string | null,
) {
  const key = JSON.stringify([document, leftSide, rightSide, sweep]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  useEffect(() => {
    const attempt = new AbortController();
    const run = async () => {
      const left = parseSide(leftSide);
      const right = parseSide(rightSide);
      if (!left || !right) throw Error("Name both sides");
      let question: CompareRequest["question"];
      if (sweep) {
        const read = await explicitPeClient.call("space.pin-read", { params: { id: sweep } });
        const pin = pinOf(read.pin);
        question = (pin && pinSweep(pin)) ?? undefined;
        if (!question) throw Error(`Pinned crossing ${sweep} keeps no host sweep to ask again`);
      }
      const request: CompareRequest = { document, left, right, ...(question ? { question } : {}) };
      const result = await callExplicit("decision.compare", request, attempt.signal);
      if (!attempt.signal.aborted) setLoaded({ key, request, result });
    };
    run().catch((e: unknown) => {
      if (!attempt.signal.aborted)
        setLoaded({ key, error: e instanceof Error ? e.message : String(e) });
    });
    return () => attempt.abort();
  }, [key, document, leftSide, rightSide, sweep]);
  return loaded?.key === key ? loaded : null;
}

/** A menu of every side the document can show; choosing one rewrites that side of the address. */
function SidePicker(p: {
  place: "left" | "right";
  value: string;
  choices: Choices | null;
  onPick: (value: string) => void;
}) {
  const all = [
    // The side's heading names what it reads: Live while Revit holds the model open, else its
    // last capture; the picker never promises live.
    { value: "live", label: "Today" },
    ...(p.choices?.points ?? []),
    ...(p.choices?.alternatives ?? []),
  ];
  const name = p.place === "left" ? "Left side" : "Right side";
  const current = all.find((o) => o.value === p.value)?.label ?? `${p.value} (as addressed)`;
  const group = (label: string, options: readonly Option[]) =>
    options.length ? (
      <MenuGroup>
        <MenuGroupLabel>{label}</MenuGroupLabel>
        {options.map((o) => (
          <MenuItem key={o.value} value={o.value}>
            {o.label}
          </MenuItem>
        ))}
      </MenuGroup>
    ) : null;
  return (
    <span className="grid gap-1" data-side-picker={p.place} data-side-value={p.value}>
      <span className="text-ink-2">{name}</span>
      <Menu onAction={(next: string) => p.onPick(next)}>
        <MenuTrigger data-control="framed" aria-label={`${name}: ${current}`}>
          {current}
        </MenuTrigger>
        <MenuContent align="start" aria-label={name}>
          {group("Today", all.slice(0, 1))}
          {group("History points", p.choices?.points ?? [])}
          {group("Alternatives", p.choices?.alternatives ?? [])}
        </MenuContent>
      </Menu>
    </span>
  );
}

export function CompareView(p: {
  document: DocumentKey | null;
  left: unknown;
  right: unknown;
  sweep: string | null;
  /** The Work route and Place the person came from (`liveReturn`): where Return to live lands. */
  from: string | null;
}) {
  const router = useRouter();
  const visit = useAddressVisit();
  const left = parseSide(p.left);
  const right = parseSide(p.right);
  const refusal = !p.document
    ? "Name a document (?target=<document key>)"
    : !left || !right
      ? "Name both sides: ?left= and ?right= as live, point:<id> or alt:<id>[:<revision>]"
      : null;
  const address = (change: Record<string, string | null>) => {
    const query = rawQuery(router);
    for (const [name, value] of Object.entries(change))
      if (value === null) query.delete(name);
      else query.set(name, value);
    void commitAddress(visit(), router, "/compare", query);
  };
  const returnToLive = () => {
    const back = new URL(p.from?.startsWith("/") ? p.from : "/", "http://app.invalid");
    if (!back.searchParams.has("place") && p.document) back.searchParams.set("target", p.document);
    void commitAddress(visit(), router, back.pathname, back.searchParams);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto" data-compare-view>
      <div className="flex flex-wrap items-end gap-2 p-gutter">
        <SideChoices document={p.document} left={p.left} right={p.right} onPick={address} />
        <Button kind="quiet" nav="back" label="Return to live" onPress={returnToLive} />
      </div>
      {refusal || !p.document || !left || !right ? (
        <div className="p-gutter">
          <OutcomeLine kind="advisory" text={refusal ?? ""} />
        </div>
      ) : (
        <Comparison
          key={`${sideParam(left)}|${sideParam(right)}`}
          document={p.document}
          left={left}
          right={right}
          sweep={p.sweep}
          onSweep={(pin) => address({ sweep: pin })}
        />
      )}
    </div>
  );
}

function SideChoices(p: {
  document: DocumentKey | null;
  left: unknown;
  right: unknown;
  onPick: (change: Record<string, string | null>) => void;
}) {
  const choices = useChoices(p.document);
  const value = (side: unknown) => {
    const parsed = parseSide(side);
    return parsed ? sideParam(parsed) : "live";
  };
  if (!p.document) return null;
  return (
    <>
      <SidePicker
        place="left"
        value={value(p.left)}
        choices={choices}
        onPick={(v) => p.onPick({ left: v })}
      />
      <SidePicker
        place="right"
        value={value(p.right)}
        choices={choices}
        onPick={(v) => p.onPick({ right: v })}
      />
      {choices?.error && <OutcomeLine kind="error" text={choices.error} />}
    </>
  );
}

function Comparison(p: {
  document: DocumentKey;
  left: CompareSide;
  right: CompareSide;
  sweep: string | null;
  onSweep: (pin: string | null) => void;
}) {
  const loaded = useComparison(p.document, sideParam(p.left), sideParam(p.right), p.sweep);
  if (!loaded)
    return (
      <div className="p-gutter" aria-busy="true">
        <OutcomeLine kind="busy" text="Comparing both sides" />
      </div>
    );
  if (loaded.error || !loaded.result)
    return (
      <div className="p-gutter" data-compare-error>
        <OutcomeLine kind="error" text={loaded.error ?? "Compare returned nothing"} />
      </div>
    );
  const { result, request } = loaded;
  const pinIds = [
    ...new Set([...result.left.pins, ...result.right.pins].flatMap((h) => pinOf(h.pin)?.id ?? [])),
  ];
  return (
    <div
      className="grid gap-2 p-gutter"
      data-compare-request={JSON.stringify(request)}
      data-compare-result={JSON.stringify(result)}
    >
      <div className="grid grid-cols-2 gap-2">
        <SideHeading view={result.left} place="left" />
        <SideHeading view={result.right} place="right" />
      </div>
      <WorkTables result={result} />
      <MeasureTable result={result} />
      {pinIds.length ? (
        <span className="grid gap-1" data-sweep-picker={p.sweep ?? ""}>
          <span className="text-ink-2">
            Ask a pinned crossing&apos;s sweep on both sides, offline
          </span>
          <Menu onAction={(next: string) => p.onSweep(next === "none" ? null : next)}>
            <MenuTrigger data-control="framed" aria-label="Offline spatial check">
              {p.sweep ? (sweepCaption(p.sweep, result) ?? p.sweep) : "No spatial check"}
            </MenuTrigger>
            <MenuContent align="start" aria-label="Offline spatial check">
              <MenuItem value="none">No spatial check</MenuItem>
              {pinIds.map((id) => (
                <MenuItem key={id} value={id}>
                  {`Sweep ${sweepCaption(id, result) ?? id}`}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        </span>
      ) : null}
    </div>
  );
}

/** The search a Compare address takes; a value that is not one is dropped, never guessed. */
export const compareSearch = (search: Record<string, unknown>) => {
  const text = z.string().min(1);
  return {
    left: text.safeParse(search.left).data,
    right: text.safeParse(search.right).data,
    sweep: z.uuid().safeParse(search.sweep).data,
    from: text.safeParse(search.from).data,
  };
};
