import { useMemo } from "react";
import { threadWorkSnapshotSchema, type Reading } from "@pe/host-contracts/agent";
import { useEnvironmentReading } from "#/host/environment-state";
import { previousOf } from "#/work/host-reading";

/** The `thread-work` Reading's last good snapshot, checked at the boundary. Nothing yet (or a
 *  malformed payload) is null. */
const threadWorksOf = (reading: Reading<unknown>) =>
  threadWorkSnapshotSchema.safeParse(previousOf(reading)).data ?? null;

/** Each thread's Work and documents, indexed by thread. `?fixture=` asks the host nothing. */
export function useThreadWorks() {
  const { reading } = useEnvironmentReading({ kind: "thread-work" }, "threadWork");
  const snapshot = threadWorksOf(reading);
  return useMemo(
    () => ({ of: new Map(snapshot?.threads.map((work) => [work.threadId, work])) }),
    [snapshot],
  );
}
