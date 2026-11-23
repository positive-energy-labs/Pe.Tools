import { z } from "zod";
import type { MachineNotice, NoticeRow } from "@pe/agent-contracts";
import { shellAttentionSchema } from "../../../../packages/agent-contracts/src/shell-state.ts";
import { peClient } from "#/host/pe-client";
import { shellReadings } from "#/host/resource-stream";

export interface NoticeView {
  readonly visible: boolean;
  readonly focused: boolean;
  readonly pathname: string;
  readonly thread: string | null;
}

function attention() {
  const frame = shellReadings().read()?.Attention;
  if (frame?.outcome.kind !== "success") return undefined;
  const parsed = shellAttentionSchema.safeParse(frame.outcome.value);
  return parsed.success ? { ...parsed.data, basis: frame.basis } : undefined;
}
export const watchDisposition = (changed: () => void) => shellReadings().subscribe(changed);

function threadOf(notice: MachineNotice): string | null {
  if (notice.act && "threadId" in notice.act) return notice.act.threadId;
  const link = /^\/pea\?thread=([^&#]+)/.exec(notice.href ?? "");
  return link ? decodeURIComponent(link[1]!) : null;
}

export function admit(
  notice: MachineNotice,
  view: NoticeView,
  now: number,
): "show" | "looking" | "acknowledged" | "snoozed" | "unavailable" {
  const current = attention();
  if (!current) return "unavailable";
  const revision = current.rows.find((row) => row.key === notice.id)?.revision;
  if (revision === undefined || revision < notice.revision) return "unavailable";
  if (revision > notice.revision) return "acknowledged";
  const recorded = Object.hasOwn(current.disposition, notice.id)
    ? current.disposition[notice.id]
    : undefined;
  if (recorded && recorded.revision >= notice.revision) {
    if (recorded.kind === "ack") return "acknowledged";
    if (recorded.until > now) return "snoozed";
  }
  if (notice.attended) return "looking";
  const thread = threadOf(notice);
  return view.visible &&
    view.focused &&
    view.pathname === "/pea" &&
    thread &&
    view.thread === thread
    ? "looking"
    : "show";
}

export async function dispose(notices: readonly MachineNotice[], disposition: "ack" | "snooze") {
  const current = attention();
  if (!current || !notices.length) return false;
  const result = await peClient.call("places.put", {
    body: {
      kind: "dispose-notice",
      disposition,
      items: notices.map(({ id, revision }) => ({ id, revision })),
      reads: { Attention: current.basis },
    },
  });
  return result.kind === "committed";
}

/** Wake is local presentation. Attention owns the retained snooze. */
export function watchWake(deliver: (row: NoticeRow) => void, interval: number) {
  let displayed = new Set<string>();
  const timer = setInterval(() => {
    const current = attention();
    if (!current) return;
    const active = new Set<string>();
    for (const row of current.rows) {
      const disposition = Object.hasOwn(current.disposition, row.key)
        ? current.disposition[row.key]
        : undefined;
      if (
        disposition?.kind !== "snooze" ||
        disposition.revision !== row.revision ||
        disposition.until > Date.now()
      )
        continue;
      const id = JSON.stringify([row.key, row.revision, disposition.until]);
      if (!displayed.has(id)) deliver(row);
      active.add(id);
    }
    displayed = active;
  }, interval);
  return () => clearInterval(timer);
}

type Store = Pick<Storage, "getItem" | "setItem">;

/** A follower's record of the last feed it saw. */
export function loadSeen(storage: Store, key: string): Readonly<Record<string, number>> | null {
  try {
    const parsed = z
      .record(z.string(), z.number())
      .safeParse(JSON.parse(storage.getItem(key) ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export function saveSeen(storage: Store, key: string, seen: Readonly<Record<string, number>>) {
  try {
    storage.setItem(key, JSON.stringify(seen));
  } catch {
    // The cursor lasts for this page when storage is unavailable.
  }
}

export function currentView(): NoticeView {
  return {
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    pathname: location.pathname,
    thread: new URLSearchParams(location.search).get("thread"),
  };
}
