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

type Row = Pick<RegisterRow, "key" | "revision" | "threadId" | "group">;

/** A finished chat's row: what it says is the chat's unread replies, held by the host per run. */
const isReplyRow = (row: Row) =>
  row.threadId !== null && row.key === `thread:${row.threadId}` && row.group === "unread";

/** Unread by the host's one record: a finished chat while any reply of it is unread, any other row
 *  until the revision a person last read. */
export const isUnseen = (runs: Pick<ShellRuns, "seen" | "replies">, row: Row) =>
  isReplyRow(row)
    ? runs.replies.some((reply) => reply.threadId === row.threadId)
    : (Object.hasOwn(runs.seen, row.key) ? (runs.seen[row.key] ?? -1) : -1) < row.revision;

/** A person's press on a row or card. A chat's reply is read where it is shown
 *  (`useAcknowledgeShown`) or by its own card (`readReplies`), never by a press on the chat's row. */
export const markSeen = (row: Row) => (isReplyRow(row) ? Promise.resolve() : see(row));

/** These replies of one chat leave its unread set. Reading is always right, so there is no basis. */
export const readReplies = (thread: string, runs: readonly string[]) =>
  peClient.call("places.put", {
    body: { kind: "read-replies", reads: {}, thread, runs: [...runs] },
  });

type Register = NonNullable<ReturnType<typeof currentRegister>>;

/** One read write against the Runs basis it was decided on; the host refuses it if that moved. */
const putSeen = (register: Register, { key, revision }: Row) =>
  peClient.call("places.put", {
    body: { kind: "see", reads: { Runs: register.basis }, items: [{ id: key, revision }] },
  });

async function see(row: Row) {
  const readings = shellReadings();
  const send = (register: Register) => putSeen(register, row);
  const current = currentRegister(readings.read());
  if (!current || !isUnseen(current, row)) return;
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
  if (next && isUnseen(next, row)) await send(next);
}

/** Overflow that clips what is inside it: the transcript's scroller and any pane around it. */
const clips = (el: Element) =>
  /(auto|scroll|hidden|clip|overlay)/.test(getComputedStyle(el).overflow);

/**
 * Whether the end of `el` has been seen, read from the page as it is now, never from an earlier
 * sample: a visible page, nothing in the app covering it (`obscuredByApp`), and the element's bottom
 * pixel row, with real width, wholly inside the viewport and inside the visible client area (inside
 * borders, without scrollbars) of every clipping ancestor: the transcript's scroller, a folded pane.
 */
export function isReplySeen(el: HTMLElement): boolean {
  if (!el.isConnected || document.visibilityState !== "visible" || obscuredByApp(el)) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const { bottom, left, right } = rect;
  const box = { top: bottom - Math.min(1, rect.height), bottom, left, right };
  const holds = (r: { top: number; bottom: number; left: number; right: number }) =>
    box.top >= r.top && box.bottom <= r.bottom && box.left >= r.left && box.right <= r.right;
  if (!holds({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }))
    return false;
  for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) {
    if (!clips(at)) continue;
    const outer = at.getBoundingClientRect();
    const top = outer.top + at.clientTop;
    const left = outer.left + at.clientLeft;
    if (!holds({ top, left, bottom: top + at.clientHeight, right: left + at.clientWidth }))
      return false;
  }
  return true;
}

/** Where a run's reply ends in the transcript: the end mark for the latest finished run, else the
 *  last moment of that run. Absent when the run is not drawn (not loaded, or scrolled out of the
 *  window the transcript holds). */
const replyEnd = (mark: HTMLElement, run: string) =>
  mark.dataset.runEnd === run
    ? mark
    : [...(mark.parentElement?.querySelectorAll<HTMLElement>("[data-turn]") ?? [])]
        .filter((moment) => moment.dataset.turn === run)
        .at(-1);

/**
 * The transcript's one writer of read replies. `mark` is drawn after the last thing the transcript
 * renders; each of this chat's unread replies is read once the end of its run is seen
 * (`isReplySeen`) at the moment of writing, and only those runs leave the unread set. Checks run on
 * a fresh reading, any scroll, the page becoming visible, and once a second while this chat has
 * unread replies (closing an app dialog moves nothing else). Focus plays no part. Not seen: another
 * program's window over the browser; a shell that hides its window without the page going hidden
 * (tray and Revit pane are expected to report hidden, unverified).
 */
export function useAcknowledgeShown(thread: string | undefined) {
  const [mark, setMark] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!mark || !thread) return;
    const readings = shellReadings();
    let sending = false;
    // Runs this mount has read; the host's next reading drops them, so they are never sent twice.
    const sent = new Set<string>();
    const attempt = () => {
      if (sending) return;
      const runs = (currentRegister(readings.read())?.replies ?? [])
        .filter((reply) => reply.threadId === thread)
        .map((reply) => reply.run)
        .filter((run) => {
          if (sent.has(run)) return false;
          const end = replyEnd(mark, run);
          return end !== undefined && isReplySeen(end);
        });
      if (!runs.length) return;
      sending = true;
      void readReplies(thread, runs)
        .then(() => runs.forEach((run) => sent.add(run)), console.error)
        .finally(() => (sending = false));
    };
    const timer = setInterval(attempt, 1_000);
    const stop = readings.subscribe(attempt);
    const scroll = { capture: true, passive: true } as const;
    document.addEventListener("scroll", attempt, scroll);
    document.addEventListener("visibilitychange", attempt);
    attempt();
    return () => {
      clearInterval(timer);
      stop();
      document.removeEventListener("scroll", attempt, scroll);
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [mark, thread]);
  return setMark;
}

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
