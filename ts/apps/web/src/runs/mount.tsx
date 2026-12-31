import { useEffect, useMemo, useState } from "react";
import { Code, stringify } from "@pe/ui/editor";
import { List, Scroll, useCollection } from "@pe/ui/list";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Chip, Empty, OutcomeLine } from "@pe/ui/write";
import { explicitHostFetch } from "@pe/web-kernel/host/runtime";
import { usePlace } from "#/frame/navigation";
import { PlainRoute } from "#/route/plain-route";

type Run = {
  runId: string;
  language: string;
  mode: string;
  status: string;
  sessionId?: string;
  documentKey?: string;
  phase?: string;
  waitingFor?: string;
  error?: string;
  startedAt: number;
  verdict?: string;
  effect?: "confirmed" | "unchanged" | "unknown";
  member?: string;
  durationMs?: number;
  elapsedMs?: number;
  progress?: { text: string; at: number };
  failureClass?: string;
  effectiveTier?: string;
  imports?: string[];
  invokedCalls?: string[];
  childRunIds?: string[];
  referencedSymbols?: string[];
  rawRevit?: string[];
  experimentalDiagnostics?: string[];
  steps?: { requestId: string; method: string; state: string }[];
};

const elapsed = (r: Run) =>
  r.elapsedMs === undefined ? undefined : `${Math.floor(r.elapsedMs / 1000)}s`;
const phaseOf = (r: Run) =>
  r.waitingFor
    ? "Waiting for run " + r.waitingFor
    : r.phase === "stopping"
      ? "Stop requested · waiting for Revit"
      : r.phase;
const verdictOf = (r: Run) => r.verdict ?? (r.status === "succeeded" ? "ok" : r.status);
const readJson = async <T,>(path: string): Promise<T> => {
  const res = await explicitHostFetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) throw Error(`Request failed (${res.status})`);
  return (await res.json()) as T;
};

export function RunsRoute() {
  const place = usePlace("runs");
  const runId = place.page.runId;
  const [runs, setRuns] = useState<Run[]>();
  const [detail, setDetail] = useState<Run | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const load = () => setRefresh((n) => n + 1);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    setBusy(true);
    const poll = async () => {
      try {
        const rows = await readJson<Run[]>("/runs");
        if (disposed) return;
        setRuns(rows);
        const selected = runId ? await readJson<Run>(`/runs/${encodeURIComponent(runId)}`) : null;
        if (disposed) return;
        setDetail(selected);
        setError(null);
      } catch (e) {
        if (!disposed) setError(String(e));
      } finally {
        if (!disposed) {
          setBusy(false);
          timer = setTimeout(poll, 2000);
        }
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [runId, refresh]);
  const list = useCollection({
    nodes: useMemo(() => runs?.map((item) => ({ key: item.runId, item })) ?? [], [runs]),
    text: (r) =>
      `${r.member ?? r.language} ${r.mode} ${verdictOf(r)} ${r.effectiveTier ?? ""} ${r.runId}`,
    selection: "one",
    selected: useMemo(() => new Set(runId ? [runId] : []), [runId]),
    onPick: (id) => place.patch({ runId: id }),
  });
  const s = detail?.runId === runId ? detail : runs?.find((r) => r.runId === runId);
  const verdict = s ? verdictOf(s) : "";
  const warn = s?.effect === "unknown" || (s?.effect === "confirmed" && verdict !== "ok");
  const steps = s?.steps?.length
    ? s.steps
    : (s?.childRunIds ?? []).map((requestId) => ({
        requestId,
        method: "runCsharp",
        state: s?.status ?? "unknown",
      }));
  const node = runs ? (
    <div className="flex min-h-0 flex-1 gap-gutter">
      <div className="flex min-h-0 w-80 shrink-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-small text-ink-2">{runs.length} runs</span>
          <Button kind="quiet" label="Refresh" busy={busy} onPress={load} />
        </div>
        <Scroll className="min-h-0 flex-1">
          <List
            of={list}
            label="Runs"
            search
            empty={
              <Empty story="scope" exit="Run through Pea, CLI, or a Page">
                No runs
              </Empty>
            }
            row={(r) => ({
              title: r.member ?? `${r.language} (${r.mode})`,
              meta: `${verdictOf(r)}${r.effect === "unknown" || (verdictOf(r) !== "ok" && r.effect === "confirmed") ? ` · ${r.effect}` : ""}${r.durationMs !== undefined ? ` · ${r.durationMs}ms` : ""}`,
              sub: r.phase
                ? [elapsed(r), r.progress?.text, phaseOf(r), r.invokedCalls?.at(-1), r.sessionId]
                    .filter(Boolean)
                    .join(" · ")
                : new Date(r.startedAt).toLocaleString(),
            })}
          />
        </Scroll>
      </div>
      <Scroll className="min-h-0 min-w-0 flex-1">
        {s ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-head">{s.member ?? `${s.language} run`}</h1>
              <Chip>{s.mode}</Chip>
              {s.phase && <Chip>{[phaseOf(s), elapsed(s)].join(" · ")}</Chip>}
              <Chip
                tone={
                  verdict === "failed" || verdict === "timed_out"
                    ? "alarm"
                    : verdict === "ok"
                      ? undefined
                      : "caution"
                }
              >
                {verdict}
              </Chip>
              <Chip tone={(s.effectiveTier ?? "stable") === "stable" ? undefined : "caution"}>
                {s.effectiveTier ?? "stable"}
              </Chip>
              {s.effect && (
                <Chip
                  tone={s.effect === "unknown" ? "alarm" : warn ? "caution" : undefined}
                >{`effect: ${s.effect}`}</Chip>
              )}
              <Chip>{s.language}</Chip>
              {s.durationMs !== undefined && (
                <span className="font-mono text-small text-ink-2">{s.durationMs}ms</span>
              )}
              {s.status === "running" && s.phase !== "stopping" && (
                <Button
                  kind="quiet"
                  label="Stop"
                  onPress={() =>
                    void explicitHostFetch(`/runs/${encodeURIComponent(s.runId)}/cancel`, {
                      method: "POST",
                    })
                      .then((response) => {
                        if (!response.ok && response.status !== 404)
                          throw Error(`Stop failed (${response.status})`);
                        load();
                      })
                      .catch((e) => setError(String(e)))
                  }
                />
              )}
            </div>
            {s.progress && (
              <p className="wrap-anywhere">
                {s.progress.text} · {new Date(s.progress.at).toLocaleTimeString()}
              </p>
            )}
            <p className="font-mono text-small text-ink-2">
              {[s.runId, s.sessionId, s.documentKey].filter(Boolean).join(" · ")}
            </p>
            {s.failureClass && (
              <OutcomeLine kind="refused" text={s.error ?? `Failure: ${s.failureClass}`} />
            )}
            {warn && (
              <OutcomeLine
                kind="refused"
                text={s.effect === "unknown" ? "Effect unknown" : "Write confirmed"}
              />
            )}
            {(
              [
                ["Experimental", s.experimentalDiagnostics, "caution"],
                ["Symbols", s.referencedSymbols],
                ["Calls", s.invokedCalls],
                ["Imports", s.imports],
                ["Raw Revit", s.rawRevit, "caution"],
              ] as const
            ).map(([label, items, tone]) =>
              items?.length ? (
                <div key={label} className="flex flex-wrap items-center gap-1">
                  <span className="text-small text-ink-2">{label}</span>
                  {items.map((x) => (
                    <Chip key={x} tone={tone}>
                      <span className="font-mono">{x}</span>
                    </Chip>
                  ))}
                </div>
              ) : null,
            )}
            {steps.length > 0 && (
              <ul className="flex flex-col gap-1 font-mono text-small">
                {steps.map((step) => (
                  <li key={step.requestId} className="flex items-center gap-2">
                    <span>{step.requestId}</span>
                    <span className="text-ink-2">{step.method}</span>
                    <Chip tone={step.state === "succeeded" ? undefined : "caution"}>
                      {step.state}
                    </Chip>
                  </li>
                ))}
              </ul>
            )}
            <ArtifactFrame label="Run receipt">
              <Code code={stringify(s)} lang="json" title="run receipt" />
            </ArtifactFrame>
          </div>
        ) : (
          <Empty story="scope" exit="Select a run to inspect its receipt, symbols, and steps">
            No run selected
          </Empty>
        )}
      </Scroll>
    </div>
  ) : null;
  return (
    <PlainRoute
      route="runs"
      reading={{ value: runs, error, loading: busy && !runs }}
      panes={{ main: { busy: busy && !runs, node } }}
    />
  );
}
