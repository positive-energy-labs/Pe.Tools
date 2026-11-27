import type { Reading } from "@pe/agent-contracts";
import type { ChatHandle } from "./route.ts";
import { readRecord } from "#/workbench/transcript";
export type { ChatHandle } from "./route.ts";
export type ChatReadingHandle = {
  value: { state: ChatHandle["value"]["state"]; value: unknown };
};

/** Drawing projection only. Both fields come from the one host context Value. */
export function chatReading<T = unknown>(
  owner: ChatReadingHandle,
  id: "machine" | "capabilities",
): Reading<T> {
  const state = owner.value,
    value = readRecord(state.value)?.[id] as T | undefined;
  if (state.state === "ready" && value !== undefined) return { state: "ready", observation: value };
  return value === undefined
    ? { state: "absent" }
    : { state: "stale", previous: value, reason: "dirtied" };
}
