import { useEffect, useSyncExternalStore } from "react";
import type { RouterHistory } from "@tanstack/react-router";

import { SwitchRow } from "@pe/kit/lang/switch-row";
import { useSurfaceHost } from "#/navigation/surface-host";
import { peClient } from "#/host/pe-client";
import { followBeat, shellReadings } from "#/host/resource-stream";
import { captureVisit, type Visit } from "#/route/address-transport";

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

import { markSeen } from "#/navigation/notice-feed";
import { cardOf, followNotices } from "./notice-follow";
const ENABLED = "pe.notices.os";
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

async function openNotice(visit: Visit, notice: ReturnType<typeof cardOf>) {
  await markSeen(notice.id, notice.revision).catch(console.error);
  const { href } = notice;
  if (href && visit.current()) visit(() => window.location.assign(href));
}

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

export function OsNotices({ history }: { history: RouterHistory }) {
  const host = useSurfaceHost();
  const on = useSyncExternalStore(subscribe, enabled, () => false);
  // The tray's own WebView is the card; a native shell has its own delivery.
  const follows = on && host.surface !== "tray" && !host.native;
  useEffect(() => {
    if (!follows) return;
    return followNotices("browser", (row) => {
      const notice = cardOf(row);
      const os = new Notification(notice.title, {
        body: notice.body.slice(0, BODY),
        tag: notice.id,
      });
      os.onclick = () => {
        const visit = captureVisit(history);
        window.focus();
        void openNotice(visit, notice);
        os.close();
      };
    });
  }, [follows, history]);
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
