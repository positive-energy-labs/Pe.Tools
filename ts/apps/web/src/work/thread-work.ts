import { useMemo } from "react";
import { threadWorkSnapshotSchema, type Reading } from "@pe/host-contracts/agent";
import { previousOf, useEnvironmentReading } from "#/host/environment-state";

const threadWorksOf = (reading: Reading<unknown>) =>
  threadWorkSnapshotSchema.safeParse(previousOf(reading)).data ?? null;

export function useThreadWorks() {
  const { reading } = useEnvironmentReading({ kind: "thread-work" }, "threadWork");
  const snapshot = threadWorksOf(reading);
  return useMemo(
    () => ({ of: new Map(snapshot?.threads.map((work) => [work.threadId, work])) }),
    [snapshot],
  );
}
