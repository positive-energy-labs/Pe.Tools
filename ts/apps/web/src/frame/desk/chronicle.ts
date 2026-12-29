import { useEffect, useMemo, useReducer, useState } from "react";
import { shellActivity, type RegisterRow } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { explicitPeClient } from "#/host/pe-client";
import { isUnseen, type currentRegister } from "#/navigation/notice-feed";
import { runTitle } from "#/frame/register";

type ActivityPage = z.infer<typeof shellActivity.data>;
type ActivityRow = ActivityPage["rows"][number];

export type ChronicleLane =
  | "needs"
  | "pea"
  | "model"
  | "work"
  | "bluebeam"
  | "people"
  | "apps"
  | "machine";

export interface ChronicleEvent {
  readonly id: string;
  readonly at: number;
  readonly through: number;
  readonly undated?: true;
  readonly unsettled?: true;
  readonly lane: ChronicleLane;
  readonly level: 1 | 2 | 3;
  readonly tone: "alarm" | "caution" | "done" | "accent" | "neutral";
  readonly kindLabel: string;
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string | null;
  readonly docName: string | null;
  readonly unread: boolean;
  readonly registerRow?: RegisterRow;
}

export const LANE_META: readonly {
  readonly id: ChronicleLane;
  readonly label: string;
  readonly short: string;
}[] = [
  { id: "needs", label: "Needs you", short: "Needs" },
  { id: "pea", label: "Pea", short: "Pea" },
  { id: "model", label: "Model & Sync", short: "Model" },
  { id: "work", label: "Work & Acts", short: "Work" },
  { id: "bluebeam", label: "Bluebeam", short: "Revu" },
  { id: "people", label: "Meetings & Chat", short: "People" },
  { id: "apps", label: "Desktop & Web", short: "Apps" },
  { id: "machine", label: "Machine", short: "Host" },
];

const MAX_LOG_AGE_MS = 7 * 86_400_000;

export const LOG_TICKS: readonly { readonly label: string; readonly ageMs: number }[] = [
  { label: "7 d", ageMs: 7 * 86_400_000 },
  { label: "2 d", ageMs: 2 * 86_400_000 },
  { label: "1 d", ageMs: 86_400_000 },
  { label: "8 h", ageMs: 8 * 3_600_000 },
  { label: "1 h", ageMs: 3_600_000 },
  { label: "10 m", ageMs: 10 * 60_000 },
  { label: "1 m", ageMs: 60_000 },
  { label: "NOW", ageMs: 0 },
];

export function logX(at: number, now: number, maxAgeMs = MAX_LOG_AGE_MS): number {
  const age = Math.max(0, Math.min(maxAgeMs, now - at));
  const norm = Math.log1p(age / 30_000) / Math.log1p(maxAgeMs / 30_000);
  return 1 - norm;
}

export function timeFromLogX(fraction: number, now: number, maxAgeMs = MAX_LOG_AGE_MS): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  const norm = 1 - clamped;
  const age = Math.expm1(norm * Math.log1p(maxAgeMs / 30_000)) * 30_000;
  return Math.round(now - age);
}

export function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function fmtRelative(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))}s ago`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${(diff / 3_600_000).toFixed(1)}h ago`;
  return `${Math.round(diff / 86_400_000)}d ago`;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return "";
  if (ms < 59_500) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function docShortName(key: string | null | undefined): string | null {
  if (!key) return null;
  const parts = key.split(/[\\/]/);
  return (parts.at(-1) ?? key).replace(/\.rvt$/i, "");
}

export function projectActivityRow(row: ActivityRow): ChronicleEvent | null {
  if (row.source === "attention") return null;
  const key =
    "seq" in row
      ? row.seq
      : row.source === "pea"
        ? [row.run.thread, row.run.turn]
        : row.source === "observed"
          ? [row.from, row.id]
          : row.id;
  const through = "through" in row ? row.through : row.at;
  const unsettled = "end" in row && row.end === "unknown";
  const duration = unsettled ? "End unknown" : fmtDuration(through - row.at);
  const event = {
    id: JSON.stringify([row.source, key]),
    at: row.at,
    through,
    ...(unsettled && { unsettled: true as const }),
    detail: null,
    docName: null,
    unread: false,
  };
  switch (row.source) {
    case "pea":
      return {
        ...event,
        lane: "pea",
        level:
          row.status === "failed" || row.status === "running" || row.status === "waiting" ? 1 : 2,
        tone:
          row.status === "failed"
            ? "alarm"
            : row.status === "running" || row.status === "waiting"
              ? "caution"
              : "accent",
        kindLabel: `Pea · ${row.status}`,
        title: row.title || `Chat ${row.run.thread.slice(0, 8)}`,
        subtitle: `Turn ${row.ordinal} · ${row.model}${row.parent ? " · subagent" : ""}`,
        unread: row.status === "waiting" || row.status === "failed",
      };
    case "sync":
      return {
        ...event,
        lane: "model",
        level: 1,
        tone: row.status === "failed" ? "alarm" : row.status === "succeeded" ? "done" : "caution",
        kindLabel: `Sync · ${row.status}`,
        title: docShortName(row.document) ?? row.document,
        subtitle: `Capture: ${row.captureOutcome}`,
        detail: row.document,
        docName: docShortName(row.document),
        unread: row.status === "failed",
      };
    case "save":
      return {
        ...event,
        lane: "model",
        level: 2,
        tone: "done",
        kindLabel: row.saveAs ? "Save As" : "Saved",
        title: docShortName(row.document) ?? row.document,
        subtitle: row.document,
        docName: docShortName(row.document),
      };
    case "document":
      return {
        ...event,
        lane: "model",
        level: 2,
        tone: "neutral",
        kindLabel: row.action.replace("document-", "Doc "),
        title: `${docShortName(row.document) ?? row.document}`,
        subtitle: row.next ? `Moved to ${docShortName(row.next)}` : row.action,
        detail: row.document,
        docName: docShortName(row.document),
      };
    case "revit":
      return {
        ...event,
        lane: "model",
        level: 3,
        tone: "neutral",
        kindLabel: row.event.kind === "view" ? "View" : "Focus",
        title: docShortName(row.target.key) ?? row.target.key,
        subtitle: row.event.kind === "view" ? `View #${row.event.viewId}` : "Active in Revit",
        detail: row.target.key,
        docName: docShortName(row.target.key),
      };
    case "work":
      return {
        ...event,
        lane: "work",
        level: 2,
        tone: "accent",
        kindLabel: `Work r${row.revision}`,
        title: `${row.key.route} · r${row.revision}`,
        subtitle:
          row.key.binding === "document"
            ? (docShortName(row.key.target) ?? row.key.target)
            : row.key.binding,
        docName: row.key.binding === "document" ? docShortName(row.key.target) : null,
      };
    case "action":
      return {
        ...event,
        lane: "work",
        level: row.state === "failed" || row.state === "incomplete" ? 1 : 3,
        tone:
          row.state === "failed" || row.state === "incomplete"
            ? "alarm"
            : row.state === "succeeded"
              ? "done"
              : "neutral",
        kindLabel: `Act · ${row.state}`,
        title: row.label ? `${row.key} · ${row.label}` : row.key,
        subtitle: row.document ? (docShortName(row.document) ?? row.document) : "Host action",
        detail: row.run ? `Pea turn ${row.run.turn}` : null,
        docName: docShortName(row.document),
        unread: row.state === "failed",
      };
    case "document-read":
      return {
        ...event,
        lane: "work",
        level: 3,
        tone: "neutral",
        kindLabel: "Read",
        title: `Pea read ${docShortName(row.target.key) ?? row.target.key}`,
        subtitle: `Turn ${row.run.turn}`,
        detail: row.target.key,
        docName: docShortName(row.target.key),
      };
    case "bluebeam":
      return {
        ...event,
        lane: "bluebeam",
        level: row.by.self ? 2 : 3,
        tone: row.by.self ? "accent" : "neutral",
        kindLabel: row.markup ?? "Studio",
        title: row.text || row.document?.name || "Studio action",
        subtitle: `${row.by.self ? "You" : (row.by.name ?? "Coworker")}${row.document?.name ? ` · ${row.document.name}` : ""}${row.page ? ` p.${row.page}` : ""}`,
        detail: `Session ${row.session}`,
        docName: row.document?.name ?? null,
      };
    case "capture":
      return {
        ...event,
        lane: "people",
        level: 2,
        tone: "done",
        kindLabel: row.device === "microphone" ? "Mic active" : "Camera active",
        title: row.app,
        subtitle: duration,
      };
    case "observed": {
      const isPeople =
        row.from === "google-calendar" ||
        row.from === "fireflies" ||
        row.from === "google-chat" ||
        row.from === "google-meet" ||
        row.from === "gmail";
      const isAutomation = row.from === "pod-automations";
      const important =
        row.from === "fireflies" ||
        row.from === "google-meet" ||
        row.from === "google-calendar" ||
        (isAutomation && row.kind === "automation.failed");
      const by = typeof row.data.by === "string" ? row.data.by : null;
      return {
        ...event,
        lane: isPeople ? "people" : isAutomation ? "work" : "apps",
        level: important ? 1 : 3,
        tone:
          row.kind === "automation.failed"
            ? "alarm"
            : row.from === "google-meet" || row.from === "fireflies"
              ? "done"
              : "neutral",
        kindLabel: row.from.replace("google-", ""),
        title: row.title || `${row.from} · ${row.kind}`,
        subtitle: [row.kind, by, duration].filter(Boolean).join(" · "),
        detail:
          typeof row.data.error === "string"
            ? row.data.error
            : typeof row.data.url === "string"
              ? row.data.url
              : typeof row.data.link === "string"
                ? row.data.link
                : null,
        unread: row.kind === "automation.failed",
      };
    }
    case "tray": {
      if (row.event.kind !== "foreground") {
        return {
          ...event,
          lane: "apps",
          level: 3,
          tone: "neutral",
          kindLabel: row.event.kind,
          title: row.event.kind === "locked" ? "Screen locked" : "Idle",
          subtitle: duration,
        };
      }
      const detailText = Object.entries(row.event.detail)
        .map(([k, v]) => `${k}: ${v}`)
        .join(" · ");
      return {
        ...event,
        lane: "apps",
        level: 3,
        tone: "neutral",
        kindLabel: row.event.app,
        title: row.event.title || row.event.app,
        subtitle: detailText || duration,
        detail: detailText || null,
      };
    }
    case "machine":
      return {
        ...event,
        lane: "machine",
        level: row.event === "revit_watch_failed" ? 1 : 3,
        tone: row.event === "revit_watch_failed" ? "alarm" : "neutral",
        kindLabel: "Host",
        title: {
          app_boot: "Pe.Tools started",
          revit_closing: "Revit closing",
          revit_process_exit: "Revit closed",
          revit_watch_failed: "Lost contact with Revit",
        }[row.event],
        subtitle: row.exitCode !== null ? `Exit code ${row.exitCode}` : "Host event",
        unread: row.event === "revit_watch_failed",
      };
  }
}

function projectRegisterRow(
  row: RegisterRow,
  register: NonNullable<ReturnType<typeof currentRegister>>,
  now: number,
): ChronicleEvent {
  const parsed = row.at ? Date.parse(row.at) : NaN;
  const at = Number.isFinite(parsed) ? parsed : now;
  const unread = isUnseen(register, row);
  const urgent =
    row.group === "waits" || row.group === "failed" || row.group === "interrupted" || unread;
  return {
    id: `reg:${row.key}`,
    ...(!Number.isFinite(parsed) && { undated: true }),
    at,
    through: at,
    lane: urgent ? "needs" : "work",
    level: urgent ? 1 : 2,
    tone:
      row.group === "failed"
        ? "alarm"
        : row.group === "waits" || row.group === "interrupted"
          ? "caution"
          : unread
            ? "done"
            : "accent",
    kindLabel: row.verb,
    title: runTitle(row),
    subtitle: [row.where, row.visibleDetail ?? row.says].filter(Boolean).join(" · "),
    detail: row.detail ?? null,
    docName: row.where || null,
    unread,
    registerRow: row,
  };
}

async function readActivity(toMs: number, signal: AbortSignal) {
  const events: ChronicleEvent[] = [];
  let after: ActivityPage["next"] = null;
  const range = { fromMs: toMs - MAX_LOG_AGE_MS, toMs, newestFirst: true };
  for (let page = 0; page < 6; page++) {
    const args = after ? { ...range, after } : range;
    const response = await explicitPeClient.call(
      "reads.value",
      { body: { read: shellActivity.key, args } },
      { signal },
    );
    const value = shellActivity.data.parse(response.value);
    for (const row of value.rows) {
      const event = projectActivityRow(row);
      if (event) events.push(event);
    }
    after = value.next;
    if (!after) return { events, truncated: value.coverage.truncated };
  }
  return { events, truncated: true };
}

export function useDeskChronicle(register: ReturnType<typeof currentRegister>, visible = true) {
  const [activity, setActivity] = useState<Awaited<ReturnType<typeof readActivity>>>();
  const [reading, setReading] = useState<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const [revision, reload] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!visible) return;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      clearTimeout(timer);
      request?.abort();
      if (document.visibilityState === "hidden") return;
      const mine = (request = new AbortController());
      const { signal } = mine;
      const end = Date.now();
      setNow(end);
      setReading(mine);
      try {
        const result = await readActivity(end, signal).catch((failure: unknown) => {
          if (
            !signal.aborted &&
            failure instanceof Error &&
            "status" in failure &&
            failure.status === 409
          )
            return readActivity(end, signal);
          throw failure;
        });
        if (signal.aborted) return;
        setActivity(result);
        setError(null);
      } catch {
        if (signal.aborted) return;
        setError("Couldn’t refresh activity. Try Refresh to check for newer events.");
      } finally {
        setReading((current) => (current === mine ? null : current));
      }
      timer = setTimeout(refresh, 60_000);
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      request?.abort();
      clearTimeout(timer);
    };
  }, [visible, revision]);

  const events = useMemo(() => {
    const live = register?.rows.map((row) => projectRegisterRow(row, register, now)) ?? [];
    return live.concat(activity?.events ?? []).sort((a, b) => b.at - a.at);
  }, [activity, register, now]);

  return {
    events,
    answered: activity !== undefined,
    reading: reading !== null,
    error,
    now,
    reload,
    truncated: activity?.truncated ?? false,
  };
}
