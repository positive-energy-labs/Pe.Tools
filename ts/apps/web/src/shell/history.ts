import { browserAddress } from "#/route/address-transport";
import {
  historyPointSchema,
  recordedWorkSchema,
  workKey,
  type HistoryPoint,
  type HistoryPose,
} from "@pe/agent-contracts";
import { z } from "zod";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import type { WorkJournalDoor } from "@pe/agent-contracts";
import type { AdmittedPage } from "@pe/web-kernel/route/typed-route";

export const historySnapshotSchema = z.object({
  point: historyPointSchema,
  work: z.array(recordedWorkSchema),
});
export type HistorySnapshot = z.infer<typeof historySnapshotSchema>;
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
  if (!response.ok) throw Error(value?.error?.message ?? "History unavailable");
  return value;
};
export const publicationPose = (
  instance: string,
  route: string,
  page: AdmittedPage,
): HistoryPose => ({
  instance,
  route,
  page: { ...page },
  href: `${browserAddress().pathname}${browserAddress().search}`,
});

/** A snapshot owns all Work inputs for this mount. No current feed or journal is acquired. */
export function recordedWorkDoor(snapshot: HistorySnapshot): WorkJournalDoor {
  const refuse = () => {
    throw Error("needs live Revit");
  };
  return {
    lifetime: "subscription",
    accepted: refuse,
    submit: refuse,
    submitWork: refuse,
    receipts() {
      return {
        subscribe(deliver) {
          deliver({ kind: "ready", receipts: { rows: [], from: 0 as never, through: 0 as never } });
          return () => {};
        },
      };
    },
    open(scope) {
      return {
        subscribe(deliver) {
          const work = snapshot.work.find((w) => workKey(w.handle.key) === workKey(scope.key));
          if (!work)
            deliver({
              kind: "failed",
              failure: {
                kind: "failed",
                code: "history.unavailable",
                message: "Work was not published at this point",
              },
            });
          else
            deliver({
              kind: "ready",
              snapshot: { handle: work.handle, revision: work.revision, value: work.doc },
              history: { acks: [], from: work.revision + 1 },
            });
          return () => {};
        },
      };
    },
  };
}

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
