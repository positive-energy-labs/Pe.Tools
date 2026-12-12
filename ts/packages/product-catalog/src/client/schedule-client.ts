import { contextFetch as fetch } from "@pe/runtime/context";
import {
  scheduleReadingSchema,
  scheduleCatalogSchema,
  type ScheduleCatalog,
  type ScheduleReading,
  type ScheduleReadKey,
  type DocumentKey,
} from "@pe/host-contracts/agent";
type ScheduleResult<K extends ScheduleReadKey> = K extends "schedule.grid.catalog"
  ? ScheduleCatalog
  : ScheduleReading;

export async function readScheduleCapture<K extends ScheduleReadKey>(
  key: K,
  input: Record<string, unknown>,
  target: DocumentKey | undefined,
  base = "",
  session?: string,
): Promise<ScheduleResult<K>> {
  const response = await fetch(`${base}/schedules/readings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(session ? { "x-pe-bridge-session-id": session } : {}),
    },
    body: JSON.stringify({ key, input, target }),
  });
  const value = await response.json();
  // The status rides on the error: a 4xx is the host refusing the read (its `error` is the reason), anything else failed.
  if (!response.ok)
    throw Object.assign(
      Error((value as { error?: string }).error ?? `Schedule read failed (${response.status})`),
      { status: response.status },
    );
  const parsed =
    key === "schedule.grid.catalog"
      ? scheduleCatalogSchema.parse(value)
      : scheduleReadingSchema.parse(value);
  return parsed as ScheduleResult<K>;
}
