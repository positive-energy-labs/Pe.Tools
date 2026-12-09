import { useSyncExternalStore } from "react";
import {
  shellRunsSchema,
  type RegisterRow,
  type ShellCut,
  type ShellRuns,
} from "@pe/agent-contracts";
import { shellReadings } from "#/work/host-reading";
import { peClient } from "#/host/pe-client";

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

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
