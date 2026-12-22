import { useEffect, useSyncExternalStore } from "react";

import { Switch } from "@pe/ui/write";
import { useSurfaceHost } from "#/navigation/surface-host";
import { captureVisit, followExternalAddress, type AddressHistory, type Visit } from "#/route/url";
import { followNotices, type Due } from "./notice-follow";

const ENABLED = "pe.notices.os";
const BODY = 240;

const listeners = new Set<() => void>();
const state = () =>
  typeof Notification === "undefined"
    ? "unsupported"
    : Notification.permission === "denied"
      ? "denied"
      : Notification.permission === "granted" && window.localStorage.getItem(ENABLED) === "on"
        ? "on"
        : "off";
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

async function openNotice(visit: Visit, { notice, see }: Due) {
  await see().catch(console.error);
  const { href } = notice;
  if (href && visit.current()) followExternalAddress(visit, href);
}

async function setOsNotices(on: boolean) {
  const granted =
    on &&
    (Notification.permission === "granted" ||
      (await Notification.requestPermission()) === "granted");
  window.localStorage.setItem(ENABLED, granted ? "on" : "off");
  listeners.forEach((listener) => listener());
}

export function OsNotices({ history }: { history: AddressHistory }) {
  const host = useSurfaceHost();
  const on = useSyncExternalStore(subscribe, state, () => "off") === "on";
  const follows = on && host.surface !== "tray" && !host.native;
  useEffect(() => {
    if (!follows) return;
    return followNotices("browser", (due) => {
      const { notice } = due;
      const os = new Notification(notice.title, {
        body: notice.body.slice(0, BODY),
        tag: notice.id,
      });
      os.onclick = () => {
        const visit = captureVisit(history);
        window.focus();
        void openNotice(visit, due);
        os.close();
      };
    });
  }, [follows, history]);
  return null;
}

export function OsNoticeSettings() {
  const now = useSyncExternalStore(subscribe, state, () => "off");
  return (
    <Switch
      row
      label="Notify me in this browser"
      says="Raises Pea finished turns, approvals and updates as system notifications while the tray is not running"
      checked={now === "on"}
      act={setOsNotices}
      refusal={
        now === "unsupported"
          ? "This browser cannot raise notifications."
          : now === "denied"
            ? "Notifications are blocked for this site in the browser settings."
            : null
      }
    />
  );
}
