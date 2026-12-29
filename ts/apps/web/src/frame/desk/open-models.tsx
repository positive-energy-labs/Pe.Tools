import { useEffect, useState } from "react";
import { Cloud, File, FileBox } from "lucide-react";
import { Button, Input, Switcher } from "@pe/ui/write";
import { explicitPeClient } from "#/host/pe-client";
import { pastedModel, type OpenSource } from "#/machine/open-model";
import { glyph } from "../glyph";
import {
  askOf,
  recentRefusal,
  recentRevitTargets,
  type useDeskReadings,
  type useRevitLaunch,
} from "./model";

const cloudWords = {
  "needs-revit": "Connect Revit to browse cloud models.",
  disabled: "Cloud search is off.",
  loading: "Finding cloud models…",
  error: "Cloud search unavailable. Recent cloud models may still appear.",
  ready: "",
};

function useCloudModels(enabled: boolean) {
  const [result, setResult] = useState<{ rows: OpenSource[]; status: keyof typeof cloudWords }>({
    rows: [],
    status: "loading",
  });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const { documents, cloudStatus } = await explicitPeClient.call(
          "documents.list",
          {},
          { signal },
        );
        if (signal.aborted) return;
        setResult({
          rows: documents.filter((d) => d.cloud && d.source !== "open"),
          status: cloudStatus,
        });
        if (cloudStatus === "loading") timer = setTimeout(load, 1500);
      } catch {
        if (!signal.aborted) setResult({ rows: [], status: "error" });
      }
    };
    setResult({ rows: [], status: "loading" });
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled]);
  return result;
}

const sources = [
  { value: "recent", label: "Recent" },
  { value: "cloud", label: "Cloud" },
] as const;
export function OpenModels({
  readings: { recents, years, sessions, loading },
  launch,
  visible,
}: {
  readings: ReturnType<typeof useDeskReadings>;
  launch: ReturnType<typeof useRevitLaunch>;
  visible: boolean;
}) {
  const [query, search] = useState("");
  const [source, choose] = useState<"recent" | "cloud">("recent");
  const cloud = useCloudModels(visible && source === "cloud");
  const typed = pastedModel(query);
  const scope = source === "cloud" ? cloud.rows : recents;
  const rows = scope.filter((r) =>
    [r.title, r.path, r.year].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  if (typed && !rows.some((r) => r.selector.toLowerCase() === typed.selector.toLowerCase()))
    rows.unshift(typed);
  const status =
    source === "cloud" ? cloudWords[cloud.status] : loading ? "Checking recent models…" : "";
  return (
    <section aria-label="Open in Revit" data-desk-section="">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2>Open in Revit</h2>
        <Switcher label="Model source" value={source} options={sources} onChange={choose} />
      </div>
      <div className="py-1">
        <Input
          type="search"
          aria-label="Find a Revit model"
          placeholder="Find a model or paste a file path…"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      </div>
      {status && (
        <p role="status" className="text-small text-ink-2">
          {status}
        </p>
      )}
      <div data-open-list="">
        {rows.map((recent) => {
          const targets = recentRevitTargets(recent, sessions, years);
          const why =
            recentRefusal(recent) ??
            (!targets.length && !loading
              ? `No available Revit ${recent.year ?? "window"}`
              : undefined);
          return (
            <div key={recent.selector} data-desk-recent="">
              {glyph(recent.cloud ? Cloud : /\.rfa$/i.test(recent.path) ? FileBox : File)}
              <div className="min-w-0 flex-1">
                <div className="wrap-anywhere font-strong">{recent.title}</div>
                <div data-mono="" dir="auto">
                  {recent.path}
                </div>
                {why && (
                  <p data-tone="caution" className="text-small">
                    {why}
                  </p>
                )}
                <div className="flex flex-wrap gap-1 pt-1">
                  {targets.map(({ into, label }) => (
                    <Button
                      key={JSON.stringify(into)}
                      kind="framed"
                      label={`Open ${recent.title} in ${label}`}
                      refusal={why ?? launch.refusal}
                      onPress={() => launch.setAsk(askOf(recent, into))}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
        {!rows.length && !status && (
          <p className="py-2 text-small text-ink-2">
            {query
              ? "No matches. Paste a full RVT or RFA path."
              : "No models listed. Paste a path to open one."}
          </p>
        )}
      </div>
      {!!years.length && (
        <div className="flex flex-wrap items-center gap-1 py-1">
          <span className="text-small text-ink-2">Start empty</span>
          {years.map((year) => (
            <Button
              key={year}
              label={`Start Revit ${year}`}
              refusal={launch.refusal}
              onPress={() => launch.start(year)}
            >
              {year}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}
