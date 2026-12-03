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

/** A finished chat's row: whether it is unread is the host's per-chat read number. */
const isReplyRow = (row: Row) =>
  row.threadId !== null && row.key === `thread:${row.threadId}` && row.group === "unread";

/** Unread by the host's one record: a finished chat while its latest reply is unread, any other
 *  row until the revision a person last read. */
export const isUnseen = (runs: Pick<ShellRuns, "seen" | "replies">, row: Row) =>
  isReplyRow(row)
    ? runs.replies.some((reply) => reply.threadId === row.threadId)
    : (Object.hasOwn(runs.seen, row.key) ? (runs.seen[row.key] ?? -1) : -1) < row.revision;

/** A person's press on a row or card. A chat's reply is read where it is shown
 *  (`useAcknowledgeShown`) or by its own card (`readReplies`), never by a press on the chat's row. */
export const markSeen = (row: Row) => (isReplyRow(row) ? Promise.resolve() : see(row));

/** Reads one chat through run `through`. Reading is always right, so there is no basis. */
export const readReplies = (thread: string, through: number) =>
  peClient.call("places.put", { body: { kind: "read-replies", reads: {}, thread, through } });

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
function isReplySeen(el: HTMLElement): boolean {
  if (!el.isConnected || document.visibilityState !== "visible" || obscuredByApp(el)) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const { bottom, left, right } = rect;
  const box = { top: bottom - Math.min(1, rect.height), bottom, left, right };
  const holds = (r: { top: number; bottom: number; left: number; right: number }) =>
    box.top >= r.top && box.bottom <= r.bottom && box.left >= r.left && box.right <= r.right;
  const viewport = document.documentElement;
  if (!holds({ top: 0, left: 0, bottom: viewport.clientHeight, right: viewport.clientWidth }))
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

/**
 * The transcript's one writer of read replies. `mark` is drawn after the last thing the transcript
 * renders and names the completed run whose final reply was drawn last (`data-run-ordinal`). Once
 * it is seen (`isReplySeen`) at the moment of writing, the chat is read through that run, whether
 * or not the chat is among the unread chats the reading carries. Checks run on a fresh reading, any
 * scroll, the page becoming visible, and once a second (closing an app dialog moves nothing else).
 * Focus plays no part. Not seen: another
 * program's window over the browser; a shell that hides its window without the page going hidden
 * (tray and Revit pane are expected to report hidden, unverified).
 */
export function useAcknowledgeShown(thread: string | undefined) {
  const [mark, setMark] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!mark || !thread) return;
    const readings = shellReadings();
    let sending = false;
    // The furthest run this mount has asked the host to read, and the reading it asked from. The
    // host holds a read to the replies it has, so a transcript ahead of it can be read short: once
    // a later reading still shows this chat unread at or below that run, it is sent again.
    let sent = -1;
    let sentFrom = "";
    const attempt = () => {
      if (sending) return;
      const through = Number(mark.dataset.runOrdinal ?? NaN);
      if (!Number.isInteger(through)) return;
      const register = currentRegister(readings.read());
      const listed = register?.replies.find((reply) => reply.threadId === thread);
      const from = JSON.stringify(register?.basis ?? null);
      const short = listed !== undefined && listed.ordinal <= through && from !== sentFrom;
      if (through <= sent && !short) return;
      // Every unread chat is listed and this one is not: it is read already, nothing to send.
      if (register && register.unreadChats === register.replies.length && !listed) return;
      if (!isReplySeen(mark)) return;
      sending = true;
      void readReplies(thread, through)
        .then(() => {
          sent = Math.max(sent, through);
          sentFrom = from;
        }, console.error)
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
