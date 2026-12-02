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

const revisionOf = (map: ShellRuns["seen"], key: string) =>
  Object.hasOwn(map, key) ? (map[key] ?? -1) : -1;

export const isUnseen = (
  runs: Pick<ShellRuns, "seen">,
  row: Pick<RegisterRow, "key" | "revision">,
) => revisionOf(runs.seen, row.key) < row.revision;

export const cardDue = (runs: ShellRuns, row: RegisterRow) =>
  row.delivery !== "quiet" &&
  isUnseen(runs, row) &&
  revisionOf(runs.delivered, row.key) < row.revision;

/** A chat run is read only when its transcript has shown it (`acknowledgeShown`), never on a press. */
const shownInTranscript = (key: string) => key.startsWith("thread:");

/** A person's press on a row or card: it reads everything except a chat run. */
export const markSeen = (key: string, revision: number) =>
  shownInTranscript(key) ? Promise.resolve() : see(key, revision);

/** The displayed transcript has shown this finished run in view on a visible page. */
export const acknowledgeShown = (key: string, revision: number) => see(key, revision);

async function see(key: string, revision: number) {
  const readings = shellReadings();
  const send = (register: NonNullable<ReturnType<typeof currentRegister>>) =>
    peClient.call("places.put", {
      body: {
        kind: "see",
        mark: "seen",
        reads: { Runs: register.basis },
        items: [{ id: key, revision }],
      },
    });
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
    let retry: ReturnType<typeof setTimeout> | undefined;
    // A covered mark, or a write that failed, is looked at again shortly: a dialog closing or a
    // dropped write raises no other event here.
    const later = () => {
      clearTimeout(retry);
      retry = setTimeout(check, 1_000);
    };
    const check = () => {
      if (!inView || sending || document.visibilityState !== "visible") return;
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
      void acknowledgeShown(key, row.revision)
        .catch((error) => {
          console.error(error);
          later();
        })
        .finally(() => (sending = false));
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry?.isIntersecting === true && entry.intersectionRatio >= 1;
        check();
      },
      { threshold: 1 },
    );
    observer.observe(mark);
    const stop = readings.subscribe(check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(retry);
      observer.disconnect();
      stop();
      document.removeEventListener("visibilitychange", check);
    };
  }, [mark, thread, turn]);
  return setMark;
}

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
