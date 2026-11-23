/**
 * The OS notification fallback: a web surface (browser tab or installed PWA) that is open while the
 * tray is not following raises the notice feed's moved rows as operating-system notifications. It
 * follows the same `notices` Reading from its own persisted record and applies the card's policy:
 * quiet for the thread the person is looking at, a revision once acknowledged, and a snoozed item. With
 * the tray following, the tray's card speaks and this stays silent. It is opt-in, because the browser
 * grants notifications only on a person's gesture.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { MachineNotice } from "@pe/agent-contracts";

import { SwitchRow } from "@pe/kit/lang/switch-row";
import { useSurfaceHost } from "#/navigation/surface-host";
import { peClient } from "#/host/pe-client";
import { followBeat, shellReadings } from "#/host/resource-stream";

/** Each mount has its own caller id, so tabs and the flyout cannot erase one another. */
export function useThreadPresence(thread: string | null) {
  useEffect(() => {
    if (!thread) return;
    const caller = crypto.randomUUID();
    const send = (visible: boolean, focused: boolean) =>
      peClient
        .call("notices.presence", {
          params: { caller },
          body: { thread, visible, focused },
        })
        .catch((error) => {
          console.error("os-notices: asynchronous operation failed", error);
          throw error;
        }); // A lost beat expires on the host.
    let associated = false;
    const requestAssociation = () => {
      const cut = shellReadings().read();
      if (associated || !cut || !document.hasFocus() || document.visibilityState !== "visible")
        return;
      associated = true;
      void peClient
        .call("places.put", {
          body: { kind: "select-thread", thread, reads: { Threads: cut.Threads.basis } },
        })
        .then((result) => {
          associated = result.kind === "committed";
        })
        .catch(() => {
          associated = false;
        });
    };
    const stopAssociation = shellReadings().subscribe(requestAssociation);
    const beat = () => {
      requestAssociation();
      return send(document.visibilityState === "visible", document.hasFocus());
    };
    const now = () => void beat().catch(() => {}); // Already said above.
    // The 5 s beat backs off while the host does not answer; a person's own move still beats at once.
    const stop = followBeat(beat, 5_000);
    document.addEventListener("visibilitychange", now);
    window.addEventListener("focus", now);
    window.addEventListener("blur", now);
    return () => {
      stop();
      stopAssociation();
      document.removeEventListener("visibilitychange", now);
      window.removeEventListener("focus", now);
      window.removeEventListener("blur", now);
      void send(false, false).catch(() => {});
    };
  }, [thread]);
}

import { cardOf, followNotices } from "./notice-follow";
import {
  admit,
  currentView,
  dispose,
  loadSeen,
  saveSeen,
  watchDisposition,
  watchWake,
} from "./notice-policy";

const ENABLED = "pe.notices.os";
const SEEN = "pe.notices.os-seen";
const WAKE_MS = 30_000;
const BODY = 240;

const listeners = new Set<() => void>();
const supported = () => typeof Notification !== "undefined";
const enabled = () =>
  supported() &&
  Notification.permission === "granted" &&
  window.localStorage.getItem(ENABLED) === "on";
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** On a person's gesture: ask the browser, and keep the answer only if it was yes. */
export async function setOsNotices(on: boolean): Promise<"on" | "off" | "denied" | "unsupported"> {
  if (!supported()) return "unsupported";
  let answer: "on" | "off" | "denied" = on ? "on" : "off";
  if (on && Notification.permission !== "granted")
    answer = (await Notification.requestPermission()) === "granted" ? "on" : "denied";
  window.localStorage.setItem(ENABLED, answer === "on" ? "on" : "off");
  listeners.forEach((listener) => listener());
  return answer;
}

export function OsNotices() {
  const host = useSurfaceHost();
  const on = useSyncExternalStore(subscribe, enabled, () => false);
  // The tray's own WebView is the card; a native shell has its own delivery.
  const follows = on && host.surface !== "tray" && !host.native;
  useEffect(() => {
    if (!follows) return;
    let tray = false;
    const waiting = new Map<string, MachineNotice>();
    const deliver = async (notice: MachineNotice) => {
      if (tray) return;
      const verdict = admit(notice, currentView(), Date.now());
      if (verdict === "unavailable") {
        waiting.set(notice.id, notice);
        const oldest = waiting.keys().next().value;
        if (waiting.size > 200 && oldest !== undefined) waiting.delete(oldest);
        return;
      }
      if (verdict !== "looking" && verdict !== "show") return;
      if (!(await dispose([notice], "ack")) || verdict === "looking") return;
      const os = new Notification(notice.title, {
        body: notice.body.slice(0, BODY),
        tag: notice.id,
      });
      os.onclick = () => {
        window.focus();
        if (notice.href) window.location.assign(notice.href);
        os.close();
      };
    };
    const raise = (notice: MachineNotice) => void deliver(notice).catch(console.error);
    const stopDisposition = watchDisposition(() => {
      const retry = [...waiting.values()];
      waiting.clear();
      retry.forEach(raise);
    });
    const stop = followNotices({
      seen: loadSeen(window.localStorage, SEEN),
      onRow: (row) => raise(cardOf(row)),
      onSeen: (seen) => saveSeen(window.localStorage, SEEN, seen),
      onTray: (present) => (tray = present),
    });
    const stopWake = watchWake((row) => raise(cardOf(row)), WAKE_MS);
    return () => {
      stop();
      stopDisposition();
      stopWake();
    };
  }, [follows]);
  return null;
}

/** The opt-in, drawn in Settings on the surfaces that can raise an OS notification. */
export function OsNoticeSettings() {
  const on = useSyncExternalStore(subscribe, enabled, () => false);
  const denied = supported() && Notification.permission === "denied";
  return (
    <SwitchRow
      label="Notify me in this browser"
      says="Raises Pea finished turns, approvals and updates as system notifications while the tray is not running"
      checked={on}
      onCheckedChange={(next) => void setOsNotices(next)}
      refusal={
        !supported()
          ? "This browser cannot raise notifications."
          : denied
            ? "Notifications are blocked for this site in the browser settings."
            : null
      }
    />
  );
}
