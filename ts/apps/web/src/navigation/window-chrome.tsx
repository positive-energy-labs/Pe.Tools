import { browserAddress, historyOf, useAddressVisit, captureVisit } from "#/route/url";
import { useEffect, useState, type RefObject } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { Inbox, MessageSquare, Pin, Settings2, X } from "lucide-react";
import { routeAt } from "@pe/agent-contracts";
import { Button } from "@pe/ui/write";
import "#/ui.css";
import { glyph } from "#/frame/desk/desk";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { startFeedback } from "#/components/feedback-picker";
import { admittedDestination, locationLabel, shellButtons } from "#/navigation/model";
import { useDestination, useNavigation } from "#/navigation/state";
import { useSurfaceHost } from "#/navigation/surface-host";

declare global {
  interface Window {
    launchQueue?: { setConsumer(consumer: (params: { targetURL?: string }) => void): void };
  }
}
const trayIcons = { Inbox, MessageSquare, Settings2 };

export function TrayChrome() {
  const host = useSurfaceHost();
  const go = useDestination();
  const visit = useAddressVisit();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // An Escape nothing else took hides an unpinned tray panel.
  useEffect(() => {
    if (host.surface !== "tray" || host.pinned) return;
    const hide = (e: KeyboardEvent) =>
      e.key === "Escape" && !e.defaultPrevented && host.hidePanel(true);
    addEventListener("keydown", hide);
    return () => removeEventListener("keydown", hide);
  }, [host]);
  if (host.surface !== "tray") return null;
  return (
    <div data-tray-chrome="" data-ground="page" role="group" aria-label="Tray panel">
      <Button
        kind="quiet"
        icon={glyph(Pin)}
        iconOnly
        label={host.pinned ? "Unpin panel" : "Pin panel"}
        pressed={host.pinned}
        onPress={() => host.setPinned(!host.pinned)}
      />
      {shellButtons(host.shell, pathname).map((button) => (
        <Button
          key={button.path}
          kind="quiet"
          label={button.label}
          icon={button.iconKey && glyph(trayIcons[button.iconKey])}
          iconOnly={!!button.iconKey}
          pressed={button.pressed}
          onPress={() => void go(button.path, visit())}
        />
      ))}
      <span className="flex-1" />
      <Button
        kind="quiet"
        nav="out"
        label="Open in window"
        onPress={() => void host.openFullWindow(browserAddress().href)}
      />
      <Button
        kind="quiet"
        icon={glyph(X)}
        iconOnly
        label="Hide panel"
        onPress={() => host.hidePanel()}
      />
    </div>
  );
}

export function useWindowChrome(surface: RefObject<HTMLElement | null>) {
  const router = useRouter();
  const host = useSurfaceHost();
  const go = useDestination();
  const location = useRouterState({ select: (state) => state.location });
  const { snapshot } = useNavigation();
  const [launchRefusal, setLaunchRefusal] = useState<string | null>(null);
  const query = new URLSearchParams(location.searchStr);
  const work = snapshot?.works.find((entry) => {
    if (!entry.url) return false;
    const url = new URL(entry.url, "http://shell.invalid");
    return (
      url.pathname === location.pathname &&
      [...url.searchParams].every(([key, value]) => query.get(key) === value)
    );
  });
  useSubjects();
  const subject = subjectState(routeAt(location.pathname) ?? "", Object.fromEntries(query)).label;
  const title = [locationLabel(location.pathname) + (subject ? " · " + subject : ""), work?.label]
    .filter(Boolean)
    .join(" / ");
  useEffect(() => {
    document.title = (import.meta.env.DEV ? "Pe.Tools Dev" : "Positive Energy") + " / " + title;
  }, [title]);
  // Feedback (Ctrl+Shift+.) by the key's position: write's `useKeys` types refuse Shift with
  // punctuation, which shifts to another character on some layouts.
  useEffect(() => {
    const feedback = (e: KeyboardEvent) =>
      (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "Period" && startFeedback();
    addEventListener("keydown", feedback);
    return () => removeEventListener("keydown", feedback);
  }, []);
  useEffect(() => {
    const node = surface.current;
    if (!node) return;
    const sync = () => {
      const color = getComputedStyle(node).backgroundColor;
      if (
        !color ||
        color === "transparent" ||
        (color.startsWith("rgba(") && color.endsWith(", 0)"))
      )
        return;
      let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement("meta");
        meta.name = "theme-color";
        document.head.append(meta);
      }
      meta.content = color;
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    const theme = matchMedia("(prefers-color-scheme: dark)");
    theme.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      theme.removeEventListener("change", sync);
    };
  }, [surface]);
  useEffect(() => {
    const queue = window.launchQueue;
    if (!queue) return;
    queue.setConsumer(({ targetURL }) => {
      if (!targetURL) return;
      const admitted = admittedDestination(targetURL, browserAddress().origin);
      setLaunchRefusal(admitted ? null : "The launch destination is not a same-origin app URL.");
      if (admitted) go(admitted, captureVisit(historyOf(router)));
    });
    return () => queue.setConsumer(() => {});
  }, [go]);
  return launchRefusal ?? host.navigationRefusal;
}
