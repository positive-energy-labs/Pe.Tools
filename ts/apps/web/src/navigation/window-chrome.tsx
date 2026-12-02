import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import {
  browserAddress,
  historyOf,
  traverseAddress,
  useAddressVisit,
  captureVisit,
} from "#/route/address-transport";
import { useEffect, useState, type RefObject } from "react";
import { useCanGoBack, useRouter, useRouterState } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Inbox,
  MessageSquare,
  Pin,
  Settings2,
  X,
} from "lucide-react";
import { routeAt } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { useScopeKeys } from "@pe/kit/keys";
import { subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { startFeedback } from "#/components/feedback-picker";
import { admittedDestination, locationLabel, shellButtons } from "#/navigation/model";
import { useDestination, useNavigation } from "#/navigation/state";
import { useSurfaceHost } from "#/navigation/surface-host";
import { canGoForward } from "@pe/web-kernel/shell/browser-address";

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
  useScopeKeys(
    host.surface === "tray" && !host.pinned
      ? [
          {
            hotkey: "Escape",
            callback: (event) => {
              if (!event.defaultPrevented) host.hidePanel(true);
            },
            label: "Hide tray panel",
            options: {
              ignoreInputs: false,
              preventDefault: false,
              stopPropagation: false,
              target: browserHasDocument() ? document.documentElement : undefined,
            },
          },
        ]
      : [],
  );
  if (host.surface !== "tray") return null;
  return (
    <div data-tray-chrome="" data-surface="page" role="group" aria-label="Tray panel">
      <Button
        icon={Pin}
        label={host.pinned ? "Unpin panel" : "Pin panel"}
        pressed={host.pinned}
        onPress={() => host.setPinned(!host.pinned)}
      />
      {shellButtons(host.shell, pathname).map((button) => (
        <Button
          key={button.path}
          label={button.label}
          icon={button.iconKey ? trayIcons[button.iconKey] : undefined}
          pressed={button.pressed}
          onPress={() => void go(button.path, visit())}
        />
      ))}
      <span className="flex-1" />
      <Button
        kind="quiet"
        icon={ExternalLink}
        label="Open in window"
        onPress={() => void host.openFullWindow(browserAddress().href)}
      >
        Open in window
      </Button>
      <Button icon={X} label="Hide panel" onPress={() => host.hidePanel()} />
    </div>
  );
}

export function WindowHistory() {
  const host = useSurfaceHost();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  useRouterState({ select: (state) => state.location.state.__TSR_index });
  const hasForward = canGoForward(historyOf(router));
  if (host.shell.history !== "window") return null;
  return (
    <span data-line-history="">
      <Button
        label="Back"
        icon={ArrowLeft}
        refusal={
          (host.native ? host.nativeHistory?.canGoBack : canGoBack)
            ? undefined
            : "No previous entry in this window's history"
        }
        onPress={() =>
          void (host.native ? host.navigateNativeHistory("back") : traverseAddress(router, "back"))
        }
      />
      <Button
        label="Forward"
        icon={ArrowRight}
        refusal={
          (host.native ? host.nativeHistory?.canGoForward : hasForward)
            ? undefined
            : "No forward entry has been observed in this window"
        }
        onPress={() =>
          void (host.native
            ? host.navigateNativeHistory("forward")
            : traverseAddress(router, "forward"))
        }
      />
    </span>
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
  useScopeKeys([
    {
      hotkey: { key: ".", mod: true, shift: true },
      callback: () => startFeedback(),
      label: "Feedback",
      options: { ignoreInputs: false },
    },
  ]);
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
