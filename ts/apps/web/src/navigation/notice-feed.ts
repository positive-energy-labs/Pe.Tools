import { useEffect, useState, useSyncExternalStore } from "react";
import {
  shellRunsSchema,
  type RegisterRow,
  type ShellCut,
  type ShellRuns,
} from "@pe/agent-contracts";
import { shellReadings } from "#/host/resource-stream";
import { peClient } from "#/host/pe-client";
import { obscuredByApp } from "#/shell/obscured";

export function currentRegister(cut: ShellCut | null) {
  const frame = cut?.Runs;
  if (frame?.outcome.kind !== "success") return undefined;
  const parsed = shellRunsSchema.safeParse(frame.outcome.value);
  return parsed.success ? { ...parsed.data, basis: frame.basis } : undefined;
}

type Row = Pick<RegisterRow, "key" | "revision" | "run">;

/** Whether a delivered or read mark covers this row: a chat run's must name that exact run, so two
 *  runs that end at the same moment are two runs; every other row compares revisions. */
const covers = (map: ShellRuns["seen"], row: Row) => {
  const mark = Object.hasOwn(map, row.key) ? map[row.key] : undefined;
  if (row.run !== undefined) return typeof mark === "object" && mark.run === row.run;
  return (
    (mark === undefined ? -1 : typeof mark === "number" ? mark : mark.revision) >= row.revision
  );
};

export const isUnseen = (runs: Pick<ShellRuns, "seen">, row: Row) => !covers(runs.seen, row);

export const cardDue = (runs: ShellRuns, row: RegisterRow) =>
  row.delivery !== "quiet" && isUnseen(runs, row) && !covers(runs.delivered, row);

/** A mark request's item: the run is always named, null for a row that is not a chat run. */
export const markItem = (row: Row) => ({
  id: row.key,
  revision: row.revision,
  run: row.run ?? null,
});

/** A chat run is read only when its transcript has shown it (`useAcknowledgeShown`), never on a press. */
const shownInTranscript = (key: string) => key.startsWith("thread:");

/** A person's press on a row or card: it reads everything except a chat run. */
export const markSeen = (key: string, revision: number) =>
  shownInTranscript(key) ? Promise.resolve() : see(key, revision);

type Register = NonNullable<ReturnType<typeof currentRegister>>;

/** One read write against the Runs basis it was decided on; the host refuses it if that moved. */
const putSeen = (register: Register, row: Pick<RegisterRow, "key" | "revision" | "run">) =>
  peClient.call("places.put", {
    body: {
      kind: "see",
      mark: "seen",
      reads: { Runs: register.basis },
      items: [markItem(row)],
    },
  });

async function see(key: string, revision: number) {
  const readings = shellReadings();
  const send = (register: Register) => putSeen(register, { key, revision });
  const current = currentRegister(readings.read());
  if (!current || !isUnseen(current, { key, revision })) return;
  const result = await send(current);
  if (result.kind !== "refused" || result.reason !== "stale-basis") return;
  // Delivery can commit between the press and its act. Retry on the next fresh Runs basis.
  const next = await new Promise<ReturnType<typeof currentRegister>>((resolve) => {
    const timer = setTimeout(() => finish(undefined), 1500);
    let stop = () => {};
    const finish = (register: ReturnType<typeof currentRegister>) => {
      clearTimeout(timer);
      queueMicrotask(() => stop());
      resolve(register);
    };
    stop = readings.subscribe((cut, fresh) => {
      const register = fresh && currentRegister(cut);
      if (register && register.basis !== current.basis) finish(register);
    });
  });
  if (next && isUnseen(next, { key, revision })) await send(next);
}

/** Overflow that clips what is inside it: the transcript's scroller and any pane around it. */
const clips = (el: Element) =>
  /(auto|scroll|hidden|clip|overlay)/.test(getComputedStyle(el).overflow);

/**
 * Whether the reply's end has been seen, read from the page as it is now, never from an earlier
 * sample: a visible page, nothing in the app covering it (`obscuredByApp`), and the marker, with real
 * width and height, wholly inside the viewport and inside the visible client area (inside borders,
 * without scrollbars) of every clipping ancestor: the transcript's scroller, a folded pane.
 */
export function isReplySeen(mark: HTMLElement): boolean {
  if (!mark.isConnected || document.visibilityState !== "visible" || obscuredByApp(mark))
    return false;
  const box = mark.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return false;
  const holds = (r: { top: number; bottom: number; left: number; right: number }) =>
    box.top >= r.top && box.bottom <= r.bottom && box.left >= r.left && box.right <= r.right;
  if (!holds({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }))
    return false;
  for (let el = mark.parentElement; el && el !== document.body; el = el.parentElement) {
    if (!clips(el)) continue;
    const outer = el.getBoundingClientRect();
    const top = outer.top + el.clientTop;
    const left = outer.left + el.clientLeft;
    if (!holds({ top, left, bottom: top + el.clientHeight, right: left + el.clientWidth }))
      return false;
  }
  return true;
}

/**
 * The read fact's one writer for chat runs: a ref for a mark drawn after the last thing a finished
 * run rendered (Pea's explanation included). The run is read once `isReplySeen` holds at the moment
 * of writing and the Register still holds this exact run unread. Checks run on the observer's
 * callback, a fresh reading, any scroll and the page becoming visible; the observer only triggers,
 * it never answers. Focus plays no part. Not seen: another program's window over the browser; a
 * shell that hides its window without the page going hidden (tray and Revit pane are expected to
 * report hidden, unverified). A toast or non-modal popover over the reply does not block reading.
 */
export function useAcknowledgeShown(thread: string | undefined, turn: string | undefined) {
  const [mark, setMark] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!mark || !thread || !turn) return;
    const key = `thread:${thread}`;
    const readings = shellReadings();
    let sending = false;
    let done = false;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // The one timer. Closing an app dialog moves no geometry, reading, scroll or visibility, so a
    // covered mark is looked at again shortly; so is a refused or failed write.
    const later = () => {
      if (disposed || done) return;
      clearTimeout(retry);
      retry = setTimeout(attempt, 1_000);
    };
    // Every write, first or retry, decides here, immediately before it is sent.
    const attempt = () => {
      if (disposed || done || sending) return;
      const register = currentRegister(readings.read());
      const row = register?.rows.find(
        (candidate) => candidate.key === key && candidate.run === turn,
      );
      // Already read (another window may have committed it): nothing to write or wait for.
      if (register && row && !isUnseen(register, row)) return void (done = true);
      if (mark.isConnected && document.visibilityState === "visible" && obscuredByApp(mark))
        return later();
      if (!isReplySeen(mark)) return;
      if (!register || !row || row.group === "working" || row.group === "waits") return;
      sending = true;
      void putSeen(register, row)
        .then(
          (result) => {
            // Committed, or already read by another window: this mounted run is acknowledged.
            if (result.kind !== "refused" || result.reason === "stale-revision") {
              done = true;
              clearTimeout(retry);
            } else later();
          },
          (error) => {
            if (disposed) return;
            console.error(error);
            later();
          },
        )
        .finally(() => (sending = false));
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(attempt, { threshold: 1 });
    observer?.observe(mark);
    const stop = readings.subscribe(attempt);
    const scroll = { capture: true, passive: true } as const;
    document.addEventListener("scroll", attempt, scroll);
    document.addEventListener("visibilitychange", attempt);
    attempt();
    return () => {
      disposed = true;
      clearTimeout(retry);
      observer?.disconnect();
      stop();
      document.removeEventListener("scroll", attempt, scroll);
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [mark, thread, turn]);
  return setMark;
}

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
