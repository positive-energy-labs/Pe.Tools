import { useCallback, useEffect, useMemo, useState } from "react";
import { shellActivity, type RegisterRow } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { peClient } from "#/host/pe-client";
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
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  return m ? `${h}h ${m}m` : `${h}h`;
}

function docShortName(key: string | null | undefined): string | null {
  if (!key) return null;
  const parts = key.split(/[\\/]/);
  return (parts.at(-1) ?? key).replace(/\.rvt$/i, "");
}

function projectActivityRow(row: ActivityRow, index: number): ChronicleEvent | null {
  switch (row.source) {
    case "attention":
      return null;
    case "pea":
      return {
        id: `pea:${row.run.thread}:${row.run.turn}:${index}`,
        at: row.at,
        through: row.through,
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
        detail:
          row.end === "unknown" ? "Running at read horizon" : fmtDuration(row.through - row.at),
        docName: null,
        unread: row.status === "waiting" || row.status === "failed",
      };
    case "sync":
      return {
        id: `sync:${row.id}:${index}`,
        at: row.at,
        through: row.at,
        lane: "model",
        level: 1,
        tone: row.status === "failed" ? "alarm" : row.status === "succeeded" ? "done" : "caution",
        kindLabel: `Sync · ${row.status}`,
        title: `Synchronized ${docShortName(row.document) ?? row.document}`,
        subtitle: `Capture: ${row.captureOutcome}`,
        detail: row.document,
        docName: docShortName(row.document),
        unread: row.status === "failed",
      };
    case "save":
      return {
        id: `save:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "model",
        level: 2,
        tone: "done",
        kindLabel: row.saveAs ? "Save As" : "Saved",
        title: `${row.saveAs ? "Saved copy of" : "Saved"} ${docShortName(row.document) ?? row.document}`,
        subtitle: row.document,
        detail: null,
        docName: docShortName(row.document),
        unread: false,
      };
    case "document":
      return {
        id: `doc:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "model",
        level: 2,
        tone: "neutral",
        kindLabel: row.action.replace("document-", "Doc "),
        title: `${docShortName(row.document) ?? row.document}`,
        subtitle: row.next ? `Moved to ${docShortName(row.next)}` : row.action,
        detail: row.document,
        docName: docShortName(row.document),
        unread: false,
      };
    case "revit":
      return {
        id: `revit:${row.id}:${index}`,
        at: row.at,
        through: row.at,
        lane: "model",
        level: 3,
        tone: "neutral",
        kindLabel: row.event.kind === "view" ? "View" : "Focus",
        title: docShortName(row.target.key) ?? row.target.key,
        subtitle: row.event.kind === "view" ? `View #${row.event.viewId}` : "Active in Revit",
        detail: row.target.key,
        docName: docShortName(row.target.key),
        unread: false,
      };
    case "work":
      return {
        id: `work:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "work",
        level: 2,
        tone: "accent",
        kindLabel: `Work r${row.revision}`,
        title: `${row.key.route} · r${row.revision}`,
        subtitle:
          row.key.binding === "document"
            ? (docShortName(row.key.target) ?? row.key.target)
            : row.key.binding,
        detail: null,
        docName: row.key.binding === "document" ? docShortName(row.key.target) : null,
        unread: false,
      };
    case "action":
      return {
        id: `act:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "work",
        level: row.state === "failed" || row.state === "incomplete" ? 1 : 3,
        tone:
          row.state === "failed" || row.state === "incomplete"
            ? "alarm"
            : row.state === "succeeded"
              ? "done"
              : "neutral",
        kindLabel: `Act · ${row.state}`,
        title: `Action ${row.id.slice(0, 8)} (${row.state})`,
        subtitle: row.document ? (docShortName(row.document) ?? row.document) : "Host action",
        detail: row.run ? `Pea turn ${row.run.turn}` : null,
        docName: docShortName(row.document),
        unread: row.state === "failed",
      };
    case "document-read":
      return {
        id: `read:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "work",
        level: 3,
        tone: "neutral",
        kindLabel: "Read",
        title: `Pea read ${docShortName(row.target.key) ?? row.target.key}`,
        subtitle: `Turn ${row.run.turn}`,
        detail: row.target.key,
        docName: docShortName(row.target.key),
        unread: false,
      };
    case "bluebeam":
      return {
        id: `bb:${row.id}:${index}`,
        at: row.at,
        through: row.at,
        lane: "bluebeam",
        level: row.by.self ? 2 : 3,
        tone: row.by.self ? "accent" : "neutral",
        kindLabel: row.markup ?? "Studio",
        title: row.text || row.document?.name || "Studio action",
        subtitle: `${row.by.self ? "You" : (row.by.name ?? "Coworker")}${row.document?.name ? ` · ${row.document.name}` : ""}${row.page ? ` p.${row.page}` : ""}`,
        detail: `Session ${row.session}`,
        docName: row.document?.name ?? null,
        unread: false,
      };
    case "capture":
      return {
        id: `cap:${row.id}:${index}`,
        at: row.at,
        through: row.through,
        lane: "people",
        level: 2,
        tone: "done",
        kindLabel: row.device === "microphone" ? "Mic active" : "Camera active",
        title: `Call / ${row.device} (${row.app})`,
        subtitle: fmtDuration(row.through - row.at) || "Active",
        detail: null,
        docName: null,
        unread: false,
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
        id: `obs:${row.from}:${row.id}:${index}`,
        at: row.at,
        through: row.through,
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
        subtitle: [row.kind, by, fmtDuration(row.through - row.at)].filter(Boolean).join(" · "),
        detail:
          typeof row.data.error === "string"
            ? row.data.error
            : typeof row.data.url === "string"
              ? row.data.url
              : typeof row.data.link === "string"
                ? row.data.link
                : null,
        docName: null,
        unread: row.kind === "automation.failed",
      };
    }
    case "tray": {
      if (row.event.kind !== "foreground") {
        return {
          id: `tray:${row.id}:${index}`,
          at: row.at,
          through: row.through,
          lane: "apps",
          level: 3,
          tone: "neutral",
          kindLabel: row.event.kind,
          title: row.event.kind === "locked" ? "Screen locked" : "Idle",
          subtitle: fmtDuration(row.through - row.at),
          detail: null,
          docName: null,
          unread: false,
        };
      }
      const detailText = Object.entries(row.event.detail)
        .map(([k, v]) => `${k}: ${v}`)
        .join(" · ");
      return {
        id: `tray:${row.id}:${index}`,
        at: row.at,
        through: row.through,
        lane: "apps",
        level: 3,
        tone: "neutral",
        kindLabel: row.event.app,
        title: row.event.title || row.event.app,
        subtitle: detailText || fmtDuration(row.through - row.at),
        detail: detailText || null,
        docName: null,
        unread: false,
      };
    }
    case "machine":
      return {
        id: `mach:${row.seq}:${index}`,
        at: row.at,
        through: row.at,
        lane: "machine",
        level: row.event === "revit_watch_failed" ? 1 : 3,
        tone: row.event === "revit_watch_failed" ? "alarm" : "neutral",
        kindLabel: row.event,
        title: row.event.replaceAll("_", " "),
        subtitle: row.exitCode !== null ? `Exit code ${row.exitCode}` : "Host event",
        detail: null,
        docName: null,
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
    at,
    through: at,
    lane: "needs",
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

export function useDeskChronicle(register: ReturnType<typeof currentRegister>) {
  const [rawRows, setRawRows] = useState<ActivityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const reload = useCallback(() => {
    let cancelled = false;
    const end = Date.now();
    const start = end - MAX_LOG_AGE_MS;
    setNow(end);
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const collected: ActivityRow[] = [];
        let after: ActivityPage["next"] = null;
        for (let page = 0; page < 6; page++) {
          const response = await peClient.call("reads.value", {
            body: {
              read: "shell.activity",
              args: { fromMs: start, toMs: end, ...(after ? { after } : {}) },
            },
          });
          const value = shellActivity.data.parse((response as { value: unknown }).value);
          collected.push(...value.rows);
          after = value.next;
          if (!after) break;
        }
        if (!cancelled) {
          setRawRows(collected);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => reload(), [reload]);

  const events = useMemo(() => {
    const live: ChronicleEvent[] = [];
    if (register) {
      for (const row of register.rows) live.push(projectRegisterRow(row, register, now));
    }
    for (let i = 0; i < rawRows.length; i++) {
      const projected = projectActivityRow(rawRows[i]!, i);
      if (projected) live.push(projected);
    }
    return live.sort((a, b) => b.at - a.at);
  }, [rawRows, register, now]);

  return { events, loading, error, now, reload };
}
