import { useSyncExternalStore } from "react";
import {
  shellRunsSchema,
  type RegisterRow,
  type ShellCut,
  type ShellRuns,
} from "@pe/host-contracts/agent";
import { readShellCut, subscribeShellCut } from "#/host/environment-state";
import { peClient } from "#/host/pe-client";

export function currentRegister(cut: ShellCut | null) {
  if (!cut) return undefined;
  const frame = cut.Runs;
  if (frame.outcome.kind !== "success") return undefined;
  const parsed = shellRunsSchema.safeParse(frame.outcome.value);
  return parsed.success ? { ...parsed.data, basis: frame.basis, seq: cut.seq } : undefined;
}

type Row = Pick<RegisterRow, "key" | "revision">;

export const isUnseen = (runs: Pick<ShellRuns, "seen">, row: Row) =>
  (Object.hasOwn(runs.seen, row.key) ? (runs.seen[row.key] ?? -1) : -1) < row.revision;

type Register = NonNullable<ReturnType<typeof currentRegister>>;

/** One read write against the Runs basis it was decided on; the host refuses it if that moved. */
const putSeen = (register: Register, { key, revision }: Row) =>
  peClient.call("places.put", {
    body: { kind: "see", reads: { Runs: register.basis }, items: [{ id: key, revision }] },
  });

export async function markSeen(row: Row) {
  const send = (register: Register) => putSeen(register, row);
  const current = currentRegister(readShellCut());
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
    stop = subscribeShellCut((cut, fresh) => {
      const register = fresh && currentRegister(cut);
      if (register && register.seq !== current.seq) finish(register);
    });
  });
  if (next && isUnseen(next, row)) await send(next);
}

// Module-level stable callbacks for useSyncExternalStore (fixes D-001 per-render re-subscribe storm).
const subscribeShellCutStable = (listener: () => void) => subscribeShellCut(() => listener());
const emptyShellCut = (): ShellCut | null => null;

export function useShellCut() {
  return useSyncExternalStore(subscribeShellCutStable, readShellCut, emptyShellCut);
}
