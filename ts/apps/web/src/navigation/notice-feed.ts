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

const revisionOf = (map: ShellRuns["seen"], key: string) => {
  const mark = Object.hasOwn(map, key) ? map[key] : undefined;
  return mark === undefined ? -1 : typeof mark === "number" ? mark : mark.revision;
};

/** A chat row is read only when its read mark names that exact run; other rows compare revisions. */
export const isUnseen = (
  runs: Pick<ShellRuns, "seen">,
  row: Pick<RegisterRow, "key" | "revision" | "run">,
) => {
  if (row.run === undefined) return revisionOf(runs.seen, row.key) < row.revision;
  const mark = Object.hasOwn(runs.seen, row.key) ? runs.seen[row.key] : undefined;
  return typeof mark !== "object" || mark.run !== row.run;
};

export const cardDue = (runs: ShellRuns, row: RegisterRow) =>
  row.delivery !== "quiet" &&
  isUnseen(runs, row) &&
  revisionOf(runs.delivered, row.key) < row.revision;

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
      items: [{ id: row.key, revision: row.revision, ...(row.run ? { run: row.run } : {}) }],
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

/**
 * The read fact's one writer for chat runs: a ref for a mark drawn after the last thing a finished
 * run rendered (Pea's explanation included). The run is read once that mark is wholly inside the
 * viewport while the page is visible and the app covers nothing over it (`obscuredByApp`), and the
 * Register holds that run unread. Focus plays no part. Not seen: another program's window over the
 * browser; a shell that hides its window without the page going hidden (tray and Revit pane are
 * expected to report hidden, unverified).
 */
export function useAcknowledgeShown(thread: string | undefined, turn: string | undefined) {
  const [mark, setMark] = useState<HTMLElement | null>(null);
  useEffect(() => {
    // No observer, no proof the run was shown: it stays unread.
    if (!mark || !thread || !turn || typeof IntersectionObserver === "undefined") return;
    const key = `thread:${thread}`;
    const readings = shellReadings();
    let inView = false;
    let sending = false;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // A covered mark or a refused or failed write is tried again shortly: a dialog closing or a
    // dropped write raises no other event here. Unmounting (the chat closed) cancels it.
    const later = () => {
      if (disposed) return;
      clearTimeout(retry);
      retry = setTimeout(attempt, 1_000);
    };
    // Every write, first or retry, decides here, immediately before it is sent: still mounted,
    // in view on a visible page, uncovered by the app, and this exact run still unread.
    const attempt = () => {
      if (disposed || !inView || sending || document.visibilityState !== "visible") return;
      if (obscuredByApp(mark)) return later();
      const register = currentRegister(readings.read());
      const row = register?.rows.find(
        (candidate) => candidate.key === key && candidate.run === turn,
      );
      if (
        !register ||
        !row ||
        row.group === "working" ||
        row.group === "waits" ||
        !isUnseen(register, row)
      )
        return;
      sending = true;
      void putSeen(register, row)
        .then(
          (result) => {
            if (result.kind === "refused") later();
          },
          (error) => {
            if (disposed) return;
            console.error(error);
            later();
          },
        )
        .finally(() => (sending = false));
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry?.isIntersecting === true && entry.intersectionRatio >= 1;
        attempt();
      },
      { threshold: 1 },
    );
    observer.observe(mark);
    const stop = readings.subscribe(attempt);
    document.addEventListener("visibilitychange", attempt);
    return () => {
      disposed = true;
      clearTimeout(retry);
      observer.disconnect();
      stop();
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [mark, thread, turn]);
  return setMark;
}

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
