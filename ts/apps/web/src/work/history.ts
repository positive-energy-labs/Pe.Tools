import { browserAddress } from "#/route/url";
import {
  historyPointSchema,
  recordedWorkSchema,
  type HistoryPoint,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import { hostFetch } from "@pe/web-kernel/host/runtime";

export const historySnapshotSchema = z.object({
  point: historyPointSchema,
  work: z.array(recordedWorkSchema),
});
export type HistorySnapshot = z.infer<typeof historySnapshotSchema>;
export class HistoryUnavailableError extends Error {
  override name = "HistoryUnavailableError";
}

let historyDisabled = false;

export const isHistoryDisabled = () => historyDisabled;

function markHistoryDisabled() {
  historyDisabled = true;
}

export const historyRequest = async (query: string, body?: unknown) => {
  const response = await hostFetch(
    `/pe/history${query}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const value = await response.json();
  if (response.status === 409 && value?.problem === "history.unavailable") {
    if (value.message === "History storage is unavailable") markHistoryDisabled();
    throw new HistoryUnavailableError(value.message ?? "History unavailable");
  }
  if (!response.ok) throw Error(value?.message ?? value?.error?.message ?? "History unavailable");
  return value;
};

export function pointHref(point: HistoryPoint, instance: string) {
  const pose = point.history.poses.find((p) => p.instance === instance);
  if (!pose) throw Error("This route was never published at this point");
  const url = new URL(pose.href, browserAddress().origin);
  url.searchParams.set("at", point.id);
  url.searchParams.set("target", point.document);
  url.searchParams.set("atInstance", instance);
  url.searchParams.delete("compare");
  url.searchParams.delete("fixture");
  return `${url.pathname}${url.search}`;
}
