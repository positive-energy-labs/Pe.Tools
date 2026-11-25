import { useSyncExternalStore } from "react";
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

export async function markSeen(key: string, revision: number) {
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

export function useShellCut() {
  const readings = shellReadings();
  return useSyncExternalStore(readings.subscribe, readings.latest, () => null);
}
