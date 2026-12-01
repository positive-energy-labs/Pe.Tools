import { randomUUID } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import { gestures, openBrowser, type BrowserPage, type BrowserSession } from "@pe/browser";
import {
  agentHasControl,
  handedBack,
  personHasControl,
  type BrowserCommand,
  type BrowserHandoff,
  type browserHandoffAction,
} from "@pe/agent-contracts/browser";
import type { Origin } from "@pe/agent-contracts";
import type { z } from "zod";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { RunRegistry } from "./run-registry.ts";

const handoffLifetimeMs = 15 * 60_000;
const closed = { state: "closed" } as const;
const refuse = (text: string, state?: string) => ({ isError: true, text, state });
const sameRun = (a: Origin, b: Origin) =>
  a.run?.thread === b.run?.thread && a.run?.turn === b.run?.turn;
const publicUrl = (raw: string) => {
  const url = URL.parse(raw);
  return url?.protocol === "http:" || url?.protocol === "https:"
    ? url.origin + url.pathname
    : undefined;
};

type Control =
  | { state: typeof agentHasControl; page: BrowserPage }
  | { state: typeof personHasControl; request: BrowserHandoff; timer: NodeJS.Timeout }
  | { state: typeof handedBack; request: BrowserHandoff; timer: NodeJS.Timeout };
type Window = {
  origin: Origin;
  thread: string;
  browser: Promise<BrowserSession>;
  control?: Control;
  targetId?: string;
  busy: boolean;
  closing?: Promise<void>;
};

function makeChatBrowser(runs: RunRegistry["Service"], home: string, profile: string) {
  // The retained browser profile belongs to the local Windows coworker. Chromium leases its
  // profile exclusively, so a second chat receives a busy result until the first window closes.
  let window: Window | undefined;
  let ended = false;

  function close(owned: Window) {
    if (owned.closing) return owned.closing;
    if (owned.control && "timer" in owned.control) clearTimeout(owned.control.timer);
    owned.closing = owned.browser
      .then(
        (browser) => browser.close(),
        () => undefined,
      )
      .finally(() => {
        if (window === owned) window = undefined;
      });
    return owned.closing;
  }
  function retire(owned: Window) {
    void close(owned).catch(() => {
      console.warn("Pea could not confirm that its browser closed.");
    });
  }
  const unsubscribe = runs.subscribe(() => {
    const owned = window;
    if (!owned || owned.closing) return;
    try {
      runs.checkpoint(owned.origin);
      if (
        owned.control?.state !== personHasControl &&
        owned.control?.state !== handedBack &&
        !runs.isOpen(owned.origin)
      )
        retire(owned);
    } catch {
      retire(owned);
    }
  });

  return {
    async closeThread(thread: string) {
      if (window?.thread !== thread) return false;
      await close(window);
      return true;
    },
    async shutdown() {
      ended = true;
      unsubscribe();
      if (window) await close(window);
    },
    handoffStatus({ thread, turn }: { thread: string; turn: string }) {
      const control = window?.control;
      return !window?.closing &&
        window?.thread === thread &&
        window.origin.run?.turn === turn &&
        control &&
        "request" in control
        ? { state: control.state, request: control.request }
        : closed;
    },
    async human({ thread, handoff, action }: z.infer<typeof browserHandoffAction>) {
      const owned = window;
      const held = owned?.control;
      if (
        !owned ||
        owned.closing ||
        owned.thread !== thread ||
        !held ||
        !("request" in held) ||
        held.request.handoff !== handoff
      )
        return closed;
      if (action === "stop") {
        await close(owned);
        return closed;
      }
      if (owned.busy) return { state: held.state };
      if (action === "handback") {
        owned.control = { ...held, state: handedBack };
        return { state: handedBack };
      }
      if (held.state === personHasControl) {
        owned.busy = true;
        try {
          const lease = await (await owned.browser).page({ targetId: owned.targetId });
          try {
            await lease.send("Page.bringToFront");
          } finally {
            await lease.release();
          }
        } finally {
          owned.busy = false;
        }
      }
      return { state: held.state };
    },
    async agent(origin: Origin, command: BrowserCommand) {
      if (ended || !origin.run || origin.caller.kind !== "pea" || !runs.isOpen(origin))
        return refuse("Pea's browser requires a running turn on this computer.");
      const thread = origin.run.thread;
      let owned = window;
      if (command.kind === "open" && !owned) {
        owned = {
          origin,
          thread,
          busy: true,
          browser: openBrowser({
            mode: "visible",
            lifetime: "caller",
            home,
            profile,
          }),
        };
        window = owned;
        try {
          const browser = await owned.browser;
          const blank = (await browser.targets()).find(
            ({ type, url }) => type === "page" && url === "about:blank",
          );
          const page = await browser.page(blank ? { targetId: blank.id } : undefined);
          if (owned.closing) return closed;
          owned.targetId = page.targetId;
          owned.control = { state: agentHasControl, page };
          const result = await navigate(page, command.input.url);
          const { windowId } = (await browser.sendRaw("Browser.getWindowForTarget", {
            targetId: page.targetId,
          })) as { windowId: number };
          return { state: agentHasControl, targetId: page.targetId, windowId, ...result };
        } catch {
          await close(owned);
          return refuse("Pea could not open its browser window.");
        } finally {
          owned.busy = false;
        }
      }
      if (!owned) return command.kind === "close" ? closed : refuse("Open Pea's browser first.");
      if (owned.thread !== thread) return refuse("Pea's browser is in use by another chat.");
      if (owned.closing) return closed;
      const control = owned.control;
      if (!control || owned.busy) return refuse("The browser is finishing another action.");
      if (control.state === personHasControl)
        return refuse(
          "The person has control. Wait for them to hand back the browser.",
          control.state,
        );
      if (control.state === handedBack) {
        if (
          command.kind !== "resume" ||
          command.input.handoff !== control.request.handoff ||
          sameRun(owned.origin, origin)
        )
          return refuse("Use browser_resume with the handoff ID in the next turn.", control.state);
        owned.busy = true;
        try {
          const page = await (await owned.browser).page({ targetId: owned.targetId });
          if (owned.closing) return closed;
          clearTimeout(control.timer);
          owned.origin = origin;
          owned.control = { state: agentHasControl, page };
          return { state: handedBack, targetId: page.targetId };
        } catch {
          await close(owned);
          return refuse("The original tab is gone. Open the website again to continue.");
        } finally {
          owned.busy = false;
        }
      }
      if (!sameRun(owned.origin, origin)) return refuse("This tab belongs to another turn.");
      const { page } = control;
      owned.busy = true;
      try {
        switch (command.kind) {
          case "open":
            return refuse(
              "This turn already has a tab. Use browser_act to navigate.",
              control.state,
            );
          case "close":
            await close(owned);
            return closed;
          case "resume":
            return refuse("The agent has control of this tab.", control.state);
          case "snapshot":
            return { state: control.state, targetId: page.targetId, ...(await snapshot(page)) };
          case "act":
            return { state: control.state, ...(await act(page, command.input)) };
          case "takeover": {
            await page.send("Page.bringToFront");
            await page.release();
            if (owned.closing) return closed;
            const request: BrowserHandoff = {
              state: personHasControl,
              handoff: randomUUID(),
              thread,
              reason: command.input.reason,
            };
            const timer = setTimeout(() => retire(owned), handoffLifetimeMs).unref();
            owned.control = { state: personHasControl, request, timer };
            return request;
          }
        }
      } catch {
        if (owned.closing) return closed;
        return refuse("The browser action could not finish. Check that the tab is still open.");
      } finally {
        owned.busy = false;
      }
    },
  };
}

async function navigate(page: BrowserPage, url: string) {
  const result = await page.send("Page.navigate", { url });
  return result.errorText
    ? { isError: true, text: "The browser could not load that address." }
    : { url: publicUrl(url) };
}

async function act(page: BrowserPage, input: Extract<BrowserCommand, { kind: "act" }>["input"]) {
  if (input.action === "navigate") return navigate(page, input.url);
  const inputGestures = gestures(page, { protectCredentials: true });
  const result =
    input.action === "type"
      ? await inputGestures.type(input.target, input.text)
      : await inputGestures.click(input.target);
  // Never project a value read from a field, including a typing mismatch.
  return {
    outcome: result.outcome,
    url: publicUrl(result.url),
    ...(result.outcome === "blocked" && { reason: result.reason }),
  };
}

async function snapshot(page: BrowserPage) {
  const { nodes } = await page.send("Accessibility.getFullAXTree");
  return {
    url: publicUrl(await page.evaluate(() => location.href)),
    nodes: nodes
      .filter((node) => !node.ignored && typeof node.name?.value === "string")
      .filter((node) => node.name!.value.trim())
      .slice(0, 200)
      .map((node) => ({ role: node.role?.value, name: node.name!.value.slice(0, 240) })),
  };
}

export class ChatBrowser extends Context.Service<ChatBrowser, ReturnType<typeof makeChatBrowser>>()(
  "pe/ChatBrowser",
) {
  static readonly layer = Layer.effect(
    ChatBrowser,
    Effect.gen(function* () {
      const runs = yield* RunRegistry;
      return yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeChatBrowser(
            runs,
            hostOwnership.rootPath,
            hostState().directory("browser", "pea-profile").path,
          ),
        ),
        (browser) =>
          Effect.tryPromise(() => browser.shutdown()).pipe(
            Effect.catch(() => Effect.logWarning("Pea could not confirm that its browser closed.")),
          ),
      );
    }),
  );
}
