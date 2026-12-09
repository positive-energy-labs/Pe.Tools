import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { z } from "zod";
import { historyListSchema, type DocumentKey, type Reading } from "@pe/agent-contracts";
import { createBasisRatchet, revisionBasis, type ReadingOutcome } from "@pe/runtime/basis";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { ListView, listOf, useList } from "@pe/kit/lang/list";
import { useAddressVisit, type Visit } from "#/route/url";
import {
  HistoryUnavailableError,
  historyRequest,
  isHistoryDisabled,
  historySnapshotSchema,
  pointHref,
  type HistorySnapshot,
} from "./history.ts";

/** Minimal address port needed by HistoryBoundary / RecordedPoints (no shell dependency). */
export interface HistoryAddressPort {
  read(): URLSearchParams;
  view(search: URLSearchParams, visit: Visit): void;
  subscribe(listener: () => void): () => void;
}

type HistoryList = z.infer<typeof historyListSchema>;
type HistoryReading = { document: DocumentKey } & Extract<
  Reading<HistoryList>,
  { state: "ready" | "failed" }
>;

const lastHistoryList = (reading: HistoryReading | null) =>
  reading?.state === "ready" ? reading.observation : reading?.previous;

/** Both shells resolve the recorded point before acquiring any live resources. */
export function HistoryBoundary({
  address,
  children,
}: {
  address: HistoryAddressPort;
  children(snapshot?: HistorySnapshot): ReactNode;
}) {
  const search = useSyncExternalStore(
    address.subscribe,
    () => address.read().toString(),
    () => "",
  );
  const at = new URLSearchParams(search).get("at");
  const [loaded, setLoaded] = useState<{
    id: string;
    snapshot?: HistorySnapshot;
    error?: string;
  } | null>(null);
  useEffect(() => {
    if (!at) return;
    let closed = false;
    void historyRequest(`?at=${encodeURIComponent(at)}`)
      .then((raw) => {
        if (!closed) setLoaded({ id: at, snapshot: historySnapshotSchema.parse(raw) });
      })
      .catch((error) => {
        if (!closed) setLoaded({ id: at, error: String(error) });
      });
    return () => {
      closed = true;
    };
  }, [at]);
  if (at && (loaded?.id !== at || !loaded.snapshot))
    return (
      <div role="status" data-tone="caution">
        {loaded?.id === at ? loaded.error : "Opening recorded point?"}
      </div>
    );
  return children(at ? loaded!.snapshot : undefined);
}

/** The recorded points of this route's document, drawn inside the Timeline popover. */
export function RecordedPoints({
  document,
  route,
  address,
  snapshot,
  compare,
  onRestore,
}: {
  document: DocumentKey | null;
  route: string;
  address: HistoryAddressPort;
  snapshot?: HistorySnapshot;
  compare: boolean;
  /** Optional raw restore handler over `work.apply` `kind: "restore"` for migrated routes. */
  onRestore?: (snapshot: HistorySnapshot) => Promise<void>;
}) {
  const visitAtPress = useAddressVisit();
  const [loaded, setLoaded] = useState<HistoryReading | null>(null);
  const [captureFailure, setCaptureFailure] = useState<{
    document: DocumentKey;
    error: string;
  } | null>(null);
  const reading = loaded?.document === document ? loaded : null;
  const captureOff = reading?.state === "ready" && !reading.observation.capturing;
  const captureProblem = captureFailure?.document === document ? captureFailure.error : undefined;
  const problem =
    captureProblem ??
    (reading?.state === "failed" ? reading.message : reading?.observation.problem);
  useEffect(() => {
    if (!document || isHistoryDisabled()) return;
    const deliveries = createBasisRatchet<HistoryList, string>();
    let closed = false;
    let request = 0;
    const refresh = async () => {
      if (isHistoryDisabled()) return;
      const issued = revisionBasis(++request);
      let result: ReadingOutcome<HistoryList, string>;
      try {
        result = {
          kind: "success",
          value: historyListSchema.parse(
            await historyRequest(`?document=${encodeURIComponent(document)}`),
          ),
        };
      } catch (error) {
        if (error instanceof HistoryUnavailableError && isHistoryDisabled()) return;
        result = { kind: "failure", error: String(error) };
      }
      if (closed) return;
      const accepted = deliveries.offer(issued, result);
      if (!accepted) return;
      setCaptureFailure((failure) => (failure?.document === document ? null : failure));
      if (accepted.kind === "success") {
        setLoaded({ document, state: "ready", observation: accepted.value });
      } else {
        setLoaded((previous) => ({
          document,
          state: "failed",
          message: accepted.error,
          previous: previous?.document === document ? lastHistoryList(previous) : undefined,
        }));
      }
    };
    void refresh();
    window.addEventListener("pe:history-change", refresh);
    return () => {
      closed = true;
      window.removeEventListener("pe:history-change", refresh);
    };
  }, [document]);
  const capture = async () => {
    try {
      if (!document) throw Error("Choose a document");
      await historyRequest("", { kind: "captured", document });
      window.dispatchEvent(new Event("pe:history-change"));
    } catch (error) {
      if (error instanceof HistoryUnavailableError && isHistoryDisabled()) return;
      if (document) setCaptureFailure({ document, error: String(error) });
    }
  };
  const live = () => {
    const visit = visitAtPress();
    const search = address.read();
    search.delete("at");
    search.delete("atInstance");
    search.delete("compare");
    address.view(search, visit);
  };
  const rows = listOf(reading ?? { state: "absent" }, (value) =>
    value.points.flatMap((point) => {
      const poses = point.history.poses.filter((p) => p.route === route);
      const label =
        point.reason.kind === "afterWrite"
          ? "After write"
          : point.reason.kind === "synced"
            ? "Synced"
            : "Captured";
      return (poses.length ? poses : [undefined]).map((pose) => ({
        point,
        pose,
        refusal: pose
          ? value.unavailable.find(
              (item) => item.point === point.id && item.instance === pose.instance,
            )?.reason
          : "This route was never published at this point",
        label,
        id: `${point.id}:${pose?.instance ?? "unavailable"}`,
      }));
    }),
  );
  const list = useList({
    ...rows,
    status: document ? rows.status : "ready",
    failure: captureProblem ?? rows.failure,
    keyOf: (item) => item.id,
    search: (item) => ({ text: [item.label] }),
    select: "none",
  });
  if (isHistoryDisabled()) return null;
  return (
    <div>
      {captureOff && (
        <div className="mb-1">
          <FactChip title="History capture is off by default; existing recorded points stay readable">
            Capture off
          </FactChip>
        </div>
      )}
      <ListView
        list={list}
        aria-label="Recorded points"
        maxHeight="min(24rem, 60vh)"
        row={(item) => ({
          label: (
            <a
              data-point={item.id}
              href={
                item.pose && !item.refusal ? pointHref(item.point, item.pose.instance) : undefined
              }
              aria-disabled={!!item.refusal}
            >
              {item.label}
            </a>
          ),
          meta: new Date(item.point.at).toLocaleString(),
          sub: item.refusal ? `Unavailable: ${item.refusal}` : undefined,
        })}
        empty={
          captureOff
            ? {
                message: "History capture is off",
                exit: "Start host with --capture-recording to record new points",
              }
            : { message: "No recorded points", exit: "Capture a point" }
        }
      />
      {snapshot ? (
        <>
          <span data-tone="caution">
            {compare ? "Now · comparing to" : "Recorded"}{" "}
            {new Date(snapshot.point.at).toLocaleString()}
          </span>
          <Button
            kind="quiet"
            label="Compare to now"
            pressed={compare}
            onClick={() => {
              const visit = visitAtPress();
              const search = address.read();
              if (compare) search.delete("compare");
              else search.set("compare", "now");
              address.view(search, visit);
            }}
          >
            Compare to now
          </Button>
          {onRestore && (
            <Button kind="quiet" label="Restore recorded Work" onPress={() => onRestore(snapshot)}>
              Restore
            </Button>
          )}
          <Button kind="quiet" label="Return to live" onClick={live}>
            Live
          </Button>
        </>
      ) : (
        <Button
          kind="quiet"
          label="Capture point"
          refusal={!document ? "Choose a document" : captureOff ? "History capture is off" : null}
          onClick={() => void capture()}
        >
          Capture
        </Button>
      )}
      {problem && rows.status !== "failed" && (
        <span role="status" data-tone="caution">
          {problem}
        </span>
      )}
    </div>
  );
}
