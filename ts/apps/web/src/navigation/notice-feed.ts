import { useEffect, useState, useSyncExternalStore } from "react";
import {
  shellRunsSchema,
  type RegisterRow,
  type ShellCut,
  type ShellRuns,
} from "@pe/agent-contracts";
import { shellReadings } from "#/host/resource-stream";
import { peClient } from "#/host/pe-client";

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
 * The read fact's one writer for chat runs: a ref for a mark drawn after a finished run's last item.
 * The run is read once that mark is wholly inside the viewport (clipped by every scroller and a
 * folded pane) while the page is visible, and the Register holds it unread. Focus plays no part:
 * the tray hides its window and Revit hides its pane with the web view alive, and both report that
 * through page visibility, not focus.
 */
export function useAcknowledgeShown(thread: string | undefined, turn: string | undefined) {
  const [mark, setMark] = useState<HTMLElement | null>(null);
  useEffect(() => {
    // No observer, no proof the run was shown: it stays unread.
    if (!mark || !thread || !turn || typeof IntersectionObserver === "undefined") return;
    const key = `thread:${thread}:${turn}`;
    const readings = shellReadings();
    let inView = false;
    let sending = false;
    const check = () => {
      if (!inView || sending || document.visibilityState !== "visible") return;
      const register = currentRegister(readings.read());
      const row = register?.rows.find((candidate) => candidate.key === key);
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
        .catch(console.error)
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
