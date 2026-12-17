/**
 * The side on screen, in the History drawer: a viewed point (`?at=`) or live. Its Work values and
 * kept crossings are what `decision.compare` resolves for exactly that side (the one selection
 * owner), never the live Work under a point. At a point the drawer can also ask a pinned crossing's
 * sweep offline over the point's own sealed evidence, fork an alternative from the point, and open
 * Compare against today.
 */
import { useEffect, useState } from "react";
import type { DocumentKey } from "@pe/host-contracts/agent";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { Button, Input, OutcomeLine } from "@pe/ui/write";
import { callHostRpc } from "#/host/client";
import { explicitPeClient } from "#/host/pe-client";
import {
  callExplicit,
  clearanceOf,
  compareHref,
  isUnset,
  liveReturn,
  crossingHref,
  feet,
  obstructionNames,
  pathText,
  pinOf,
  pinSweep,
  valueText,
  workLeaves,
  workName,
  type CompareResult,
  type Pin,
} from "./decision";
import type { HistorySnapshot } from "./history";

type Forked = { id: string; name: string; latest: number };

function useSide(document: DocumentKey, point: string | null, refresh: number) {
  const [state, setState] = useState<{ key: string; result?: CompareResult; error?: string }>();
  const key = JSON.stringify([document, point, refresh]);
  useEffect(() => {
    const attempt = new AbortController();
    callExplicit(
      "decision.compare",
      {
        document,
        left: point ? { kind: "point", pointId: point } : { kind: "live" },
        right: { kind: "live" },
      },
      attempt.signal,
    )
      .then((result) => attempt.signal.aborted || setState({ key, result }))
      .catch(
        (e: unknown) =>
          attempt.signal.aborted ||
          setState({ key, error: e instanceof Error ? e.message : String(e) }),
      );
    return () => attempt.abort();
  }, [document, point, key]);
  return state?.key === key ? state : null;
}

/** A pinned crossing's own sweep, asked again over the viewed point's sealed evidence. */
function OfflineSweep({ document, pin }: { document: DocumentKey; pin: Pin }) {
  const [state, setState] = useState<{
    busy?: true;
    answer?: OpResponseOf<"space.query">;
    error?: string;
  }>({});
  const question = pinSweep(pin);
  const ask = async () => {
    if (!question) return;
    setState({ busy: true });
    try {
      // The viewed point travels with this read (`hostFetch`): the host answers from the point only.
      const answer = await callHostRpc("space.query", { documentKey: document, question });
      setState({ answer });
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const result = state.answer ?? null;
  const clearance = clearanceOf(result?.answer);
  return (
    <div className="grid gap-1" data-offline-sweep={pin.id}>
      <Button
        kind="quiet"
        label="Sweep this crossing offline at this point"
        refusal={question ? null : "This pin keeps no host sweep"}
        busy={state.busy}
        onPress={() => void ask()}
      >
        Sweep offline here
      </Button>
      {state.error && <OutcomeLine kind="error" text={state.error} />}
      {result && (
        <span data-offline-answer={JSON.stringify(state.answer)}>
          {result.status === "answered" && clearance
            ? `${clearance.verdict} · ${feet(clearance.minClearanceFt)}${
                clearance.obstructions.length
                  ? ` · blocked by ${obstructionNames(clearance.obstructions).join(", ")}`
                  : ""
              }`
            : `Gap: ${valueText(result.status)}`}
          {result.provenance?.observationId
            ? ` · from capture ${result.provenance.observationId.slice(0, 12)}`
            : ""}
        </span>
      )}
    </div>
  );
}

/** The alternatives forked from one point, as the host lists them now. */
const forkedFrom = async (document: DocumentKey, point: string): Promise<Forked[]> =>
  (await explicitPeClient.call("alternatives.list", { query: { document } })).alternatives
    .filter((a) => a.basePointId === point)
    .map((a) => ({ id: a.alternativeId, name: a.name, latest: a.latest }));

/** Fork a named alternative from the viewed point; the list below re-reads the host at once. */
function ForkFromPoint(p: { document: DocumentKey; point: string; onForked: () => void }) {
  const [name, setName] = useState("");
  const [state, setState] = useState<{ busy?: true; error?: string; forked?: Forked[] }>({});
  useEffect(() => {
    let live = true;
    forkedFrom(p.document, p.point)
      .then((forked) => live && setState({ forked }))
      .catch(
        (e: unknown) => live && setState({ error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      live = false;
    };
  }, [p.document, p.point]);
  const fork = async () => {
    setState((s) => ({ ...s, busy: true, error: undefined }));
    try {
      // A fork names its point in its body: it is a live write, sent without the viewed point.
      await explicitPeClient.call("alternatives.fork", {
        body: { document: p.document, point: p.point, name: name.trim(), readings: [], pins: [] },
      });
      setName("");
      setState({ forked: await forkedFrom(p.document, p.point) });
      p.onForked();
    } catch (error) {
      setState((s) => ({
        ...s,
        busy: undefined,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  };
  return (
    <div className="grid gap-1" data-fork-from={p.point}>
      <form
        className="flex items-end gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          void fork();
        }}
      >
        <Input
          aria-label="Alternative name"
          placeholder="Name, e.g. C"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <Button
          type="submit"
          label="Fork alternative from this point"
          busy={state.busy}
          refusal={name.trim() ? null : "Name the alternative"}
        >
          Fork
        </Button>
      </form>
      {state.error && <OutcomeLine kind="error" text={state.error} />}
      <div className="grid" data-forked={JSON.stringify(state.forked?.map((f) => f.name) ?? [])}>
        {state.forked?.map((f) => (
          <a
            key={f.id}
            href={compareHref(
              p.document,
              { kind: "point", pointId: p.point },
              { kind: "alternative", alternativeId: f.id },
            )}
          >
            Alternative {f.name} · r{f.latest} · compare with this point
          </a>
        ))}
      </div>
    </div>
  );
}

export function SidePanel(p: { document: DocumentKey; route: string; snapshot?: HistorySnapshot }) {
  const point = p.snapshot?.point.id ?? null;
  const [refresh, setRefresh] = useState(0);
  const side = useSide(p.document, point, refresh);
  const view = side?.result?.left;
  const works = [...(view?.work ?? [])].sort(
    (a, b) => Number(b.key.route === p.route) - Number(a.key.route === p.route),
  );
  const differ = side?.result?.diff.workChanges.length ?? 0;
  return (
    <div
      className="grid gap-1 text-small"
      data-side-panel={point ? "point" : "live"}
      data-side-point={point ?? undefined}
    >
      <span className="font-strong" data-tone={point ? "caution" : undefined}>
        {p.snapshot
          ? `Recorded ${new Date(p.snapshot.point.at).toLocaleString()} · read-only`
          : "Live · today"}
      </span>
      {side === null ? (
        <OutcomeLine kind="busy" text="Reading this side" />
      ) : side.error ? (
        <OutcomeLine kind="error" text={side.error} />
      ) : (
        <>
          {works.map((w) => {
            const leaves = workLeaves(w.doc);
            const set = leaves.filter((leaf) => !isUnset(leaf.value));
            return (
              <div key={JSON.stringify(w.key)} className="grid" data-side-work={w.key.route}>
                <span className="text-ink-2">
                  {workName(w.key)} {w.revision === null ? "" : `r${w.revision}`}
                  {set.length < leaves.length
                    ? ` · ${leaves.length - set.length} fields unset`
                    : ""}
                </span>
                {set.map((leaf) => (
                  <span
                    key={JSON.stringify(leaf.path)}
                    className="font-mono"
                    data-path={JSON.stringify(leaf.path)}
                    data-value={valueText(leaf.value)}
                  >
                    {pathText(leaf.path)} = {valueText(leaf.value)}
                  </span>
                ))}
              </div>
            );
          })}
          {!works.length && <span className="text-ink-2">No Work held on this side</span>}
          {view?.pins.map((held, i) => {
            const pin = pinOf(held.pin);
            if (!pin)
              return (
                <span key={i} data-tone="caution">
                  Unreadable crossing pin
                </span>
              );
            const measured = pin.measurement;
            return (
              <div key={pin.id} className="grid" data-side-pin={pin.id}>
                <span>
                  Crossing {pin.subject} · {measured.verdict} · {feet(measured.valueFt)}
                  {measured.by === "host" && measured.obstructions.length
                    ? ` · blocked by ${obstructionNames(measured.obstructions).join(", ")}`
                    : ""}
                </span>
                <a href={crossingHref(pin.id)}>Open crossing</a>
                {point && <OfflineSweep document={p.document} pin={pin} />}
              </div>
            );
          })}
          {view?.side.gaps.map((gap) => (
            <span key={`${gap.subject}:${gap.reason}`} role="status" data-tone="caution">
              Gap · {gap.subject}: {gap.reason}
            </span>
          ))}
          {point && (
            <a
              href={compareHref(
                p.document,
                { kind: "point", pointId: point },
                { kind: "live" },
                { from: liveReturn() },
              )}
            >
              Compare with today ({differ} Work differ)
            </a>
          )}
        </>
      )}
      {point && (
        <ForkFromPoint
          document={p.document}
          point={point}
          onForked={() => setRefresh((n) => n + 1)}
        />
      )}
    </div>
  );
}
