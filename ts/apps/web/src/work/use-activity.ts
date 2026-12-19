/**
 * The band's one reader: `reads.value` with `shell.activity` over one window, following `next` until
 * null, passing each `next` cursor back unchanged. Every page must carry the first page's version,
 * horizon and Tray cutoff; a 409 `activity.changed` (or a
 * page that disagrees) drops everything read so far and starts again from the first page, so two
 * versions are never merged. Refresh is explicit: the private recorder publishes no feed updates.
 */
import { useEffect, useState } from "react";
import type { z } from "zod";
import { shellActivity, statelessReadResponse } from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { readableRefusal } from "#/route/readable-refusal";

type Data = z.output<typeof shellActivity.data>;
export type ActivityRow = Data["rows"][number];
type ActivityCoverage = Data["coverage"];

export interface ActivityWindow {
  readonly fromMs: number;
  readonly toMs: number;
  readonly zone: string;
  /** First local calendar day, `YYYY-MM-DD` in `zone`. */
  readonly day: string;
  readonly days: number;
}

export interface ActivityAnswer {
  readonly window: ActivityWindow;
  readonly asOfMs: number;
  readonly version: string;
  readonly rows: readonly ActivityRow[];
  readonly coverage: ActivityCoverage;
  readonly readAtMs: number;
  readonly pages: number;
  readonly restarts: number;
}

export type ActivityReading =
  | { readonly state: "reading"; readonly pages: number }
  | { readonly state: "ready"; readonly answer: ActivityAnswer }
  | {
      readonly state: "refused";
      readonly status: number;
      readonly problem: string | null;
      readonly message: string;
    };

const decode = statelessReadResponse(shellActivity.data);
/** Restarts allowed in one load before the band says the evidence keeps changing. */
const RESTARTS = 4;

class Changed extends Error {}
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly problem: string | null,
    message: string,
  ) {
    super(message);
  }
}

async function pageOf(
  window: ActivityWindow,
  after: unknown,
  signal: AbortSignal,
): Promise<ReturnType<typeof decode.parse>["value"]> {
  const args = { fromMs: window.fromMs, toMs: window.toMs, ...(after ? { after } : {}) };
  const response = await peClient.response(
    "reads.value",
    { body: { read: shellActivity.key, args } },
    { signal },
  );
  if (response.ok) return decode.parse(await response.json()).value;
  const problem = response.headers.get("x-pe-refusal");
  const raw = await response.json().catch(() => null);
  if (response.status === 409 && problem === "activity.changed") throw new Changed();
  const fallback = `Activity refused (${response.status})`;
  const message =
    typeof raw?.message === "string"
      ? raw.message
      : typeof raw?.error?.message === "string"
        ? raw.error.message
        : fallback;
  throw new Refusal(response.status, problem, readableRefusal(message, fallback));
}

async function load(
  window: ActivityWindow,
  signal: AbortSignal,
  progress: (pages: number) => void,
): Promise<ActivityAnswer> {
  for (let restarts = 0; restarts <= RESTARTS; restarts++) {
    try {
      const rows: ActivityRow[] = [];
      let first = await pageOf(window, undefined, signal);
      const head = first;
      let pages = 1;
      rows.push(...first.rows);
      progress(pages);
      while (first.next) {
        const page = await pageOf(window, first.next, signal);
        if (
          page.version !== head.version ||
          page.asOfMs !== head.asOfMs ||
          page.coverage.trayCutoffMs !== head.coverage.trayCutoffMs
        )
          throw new Changed();
        rows.push(...page.rows);
        progress(++pages);
        first = page;
      }
      if (rows.length !== head.coverage.totalRows) throw new Changed();
      return {
        window,
        asOfMs: head.asOfMs,
        version: head.version,
        rows,
        coverage: head.coverage,
        readAtMs: Date.now(),
        pages,
        restarts,
      };
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
    }
  }
  throw new Refusal(
    409,
    "activity.changed",
    "The recorded activity kept changing while it was being read. Refresh to try again.",
  );
}

const sameWindow = (a: ActivityWindow, b: ActivityWindow) =>
  a.fromMs === b.fromMs && a.toMs === b.toMs && a.zone === b.zone;

/**
 * Reads `window` whenever it or `generation` changes. What it returns always belongs to the window
 * asked for in this render: until the effect for a new window or refresh runs, the answer is
 * `reading`, never the last window's evidence. `held` is the last answer for this same window,
 * kept only while it is read again; a refusal drops it so old evidence never sits beside one.
 */
export function useActivity(
  window: ActivityWindow,
  generation: number,
): { reading: ActivityReading; held: ActivityAnswer | null } {
  const { fromMs, toMs, zone, day, days } = window;
  const key = `${fromMs}/${toMs}/${zone}/${generation}`;
  const [state, setState] = useState<{
    key: string | null;
    reading: ActivityReading;
    held: ActivityAnswer | null;
  }>({ key: null, reading: { state: "reading", pages: 0 }, held: null });
  useEffect(() => {
    const abort = new AbortController();
    const target: ActivityWindow = { fromMs, toMs, zone, day, days };
    const mine = `${fromMs}/${toMs}/${zone}/${generation}`;
    setState((s) => ({
      key: mine,
      reading: { state: "reading", pages: 0 },
      held: s.held && sameWindow(s.held.window, target) ? s.held : null,
    }));
    load(target, abort.signal, (pages) =>
      setState((s) => (s.key === mine ? { ...s, reading: { state: "reading", pages } } : s)),
    ).then(
      (answer) =>
        !abort.signal.aborted &&
        setState({ key: mine, reading: { state: "ready", answer }, held: answer }),
      (error: unknown) => {
        if (abort.signal.aborted) return;
        const refusal =
          error instanceof Refusal
            ? error
            : new Refusal(0, null, error instanceof Error ? error.message : String(error));
        setState({
          key: mine,
          reading: {
            state: "refused",
            status: refusal.status,
            problem: refusal.problem,
            message: refusal.message,
          },
          held: null,
        });
      },
    );
    return () => abort.abort();
  }, [fromMs, toMs, zone, day, days, generation]);
  if (state.key === key) return { reading: state.reading, held: state.held };
  return {
    reading: { state: "reading", pages: 0 },
    held: state.held && sameWindow(state.held.window, window) ? state.held : null,
  };
}
