import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { z } from "zod";
import { historyListSchema, type DocumentKey, type Reading } from "@pe/host-contracts/agent";
import { createBasisRatchet, revisionBasis, type ReadingOutcome } from "@pe/runtime/basis";
import { List, useCollection } from "@pe/ui/list";
import { Button, Chip, Empty } from "@pe/ui/write";
import { browserAddress, commitAddress, useAddressVisit, type Visit } from "#/route/url";
import { compareQuery, liveReturn } from "./decision";
import {
  HistoryUnavailableError,
  historyRequest,
  isHistoryDisabled,
  historySnapshotSchema,
  pointHref,
  type HistorySnapshot,
} from "./history.ts";
import { SidePanel } from "./side-panel";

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

export function recordedPointRows(
  points: HistoryList | undefined,
  route: string,
  currentSearch: URLSearchParams,
  pathname: string,
) {
  return (points?.points ?? []).flatMap((point) => {
    const poses = point.history.poses.filter((p) => p.route === route);
    const label = { afterWrite: "After write", synced: "Synced", captured: "Captured" }[
      point.reason.kind
    ];
    if (poses.length) {
      return poses.map((pose) => ({
        key: `${point.id}:${pose.instance}`,
        item: {
          label,
          at: new Date(point.at).toLocaleString(),
          href: pointHref(point, pose.instance),
          refusal: points!.unavailable.find(
            (item) => item.point === point.id && item.instance === pose.instance,
          )?.reason,
        },
      }));
    }
    const params = new URLSearchParams(currentSearch);
    params.set("at", point.id);
    params.set("target", point.document);
    params.delete("atInstance");
    return [
      {
        key: `${point.id}:document`,
        item: {
          label,
          at: new Date(point.at).toLocaleString(),
          href: `${pathname}?${params.toString()}`,
          refusal: undefined,
        },
      },
    ];
  });
}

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
        {loaded?.id === at ? loaded.error : "Opening checkpoint…"}
      </div>
    );
  return children(at ? loaded!.snapshot : undefined);
}

export function RecordedPoints({
  document,
  route,
  address,
  snapshot,
  onRestore,
}: {
  document: DocumentKey | null;
  route: string;
  address: HistoryAddressPort;
  snapshot?: HistorySnapshot;
  onRestore?: (snapshot: HistorySnapshot) => Promise<void>;
}) {
  const visitAtPress = useAddressVisit();
  const router = useRouter();
  const [loaded, setLoaded] = useState<HistoryReading | null>(null);
  const [captureFailure, setCaptureFailure] = useState<{
    document: DocumentKey;
    error: string;
  } | null>(null);
  const reading = loaded?.document === document ? loaded : null;
  const captureOff = reading?.state === "ready" && !reading.observation.capturing;
  const captureProblem = captureFailure?.document === document ? captureFailure.error : undefined;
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
    address.view(search, visit);
  };
  const points = lastHistoryList(reading);
  const currentSearch = address.read().toString();
  const rows = useMemo(
    () =>
      recordedPointRows(
        points,
        route,
        new URLSearchParams(currentSearch),
        browserAddress().pathname,
      ),
    [points, route, currentSearch],
  );
  const open = (href: string) => {
    const visit = visitAtPress();
    address.view(new URLSearchParams(href.split("?")[1]), visit);
  };
  const list = useCollection({
    nodes: rows,
    text: (item) => item.label,
    selection: "one",
    selected: new Set(
      rows.filter((row) => row.key.startsWith(`${snapshot?.point.id}:`)).map((row) => row.key),
    ),
    refused: (item) => (item.refusal ? `Unavailable: ${item.refusal}` : null),
    onPick: (key) => {
      const href = rows.find((row) => row.key === key)?.item.href;
      if (href) open(href);
    },
  });
  if (isHistoryDisabled()) return null;
  const said =
    captureProblem ??
    (reading?.state === "failed" ? reading.message : reading?.observation.problem);
  return (
    <div className="grid min-w-0 gap-1">
      {captureOff && <Chip>Capture off</Chip>}
      <div className="h-48">
        <List
          of={list}
          label="Recorded points"
          empty={
            <Empty
              story="scope"
              exit={captureOff ? "Points you already have still open" : "Capture a point"}
            >
              {captureOff
                ? "History checkpoints are off in this session"
                : document && !reading
                  ? "Reading checkpoints"
                  : "No checkpoints"}
            </Empty>
          }
          row={(item) => ({
            title:
              item.href && !item.refusal ? (
                <a
                  href={item.href}
                  onClick={(event) => {
                    if (
                      event.button !== 0 ||
                      event.altKey ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.shiftKey
                    )
                      return;
                    event.preventDefault();
                    open(item.href!);
                  }}
                >
                  {item.label}
                </a>
              ) : (
                item.label
              ),
            meta: item.at,
            sub: item.refusal && `Unavailable: ${item.refusal}`,
          })}
        />
      </div>
      {document && (
        <SidePanel
          key={snapshot?.point.id ?? "live"}
          document={document}
          route={route}
          snapshot={snapshot}
        />
      )}
      {snapshot ? (
        <div className="flex flex-wrap items-center gap-1">
          <Button
            kind="quiet"
            label="Compare to now"
            onPress={() =>
              void commitAddress(
                visitAtPress(),
                router,
                "/compare",
                compareQuery(
                  snapshot.point.document,
                  { kind: "point", pointId: snapshot.point.id },
                  { kind: "live" },
                  { from: liveReturn() },
                ),
              )
            }
          />
          {onRestore && (
            <Button
              kind="quiet"
              label="Restore recorded Work"
              onPress={() => void onRestore(snapshot)}
            >
              Restore
            </Button>
          )}
          <Button kind="quiet" label="Return to live" onPress={live}>
            Live
          </Button>
        </div>
      ) : !captureOff ? (
        <Button
          kind="quiet"
          label="Capture point"
          refusal={document ? null : "Choose a document"}
          onPress={() => void capture()}
        >
          Capture
        </Button>
      ) : null}
      {said && (
        <span role="status" data-tone="caution">
          {said}
        </span>
      )}
    </div>
  );
}
