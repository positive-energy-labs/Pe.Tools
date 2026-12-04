import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Context, Effect, Layer } from "effect";
import { gestures, type BrowserPage } from "@pe/browser";
import { RevitBridge } from "@pe/host-internal/bridge";
import { NodeServices } from "@effect/platform-node";
import {
  agentHasControl,
  handedBack,
  personHasControl,
  type BrowserCommand,
  type BrowserHandoff,
  type PaneIntent,
  type RevitPaneSelector,
  type browserHandoffAction,
  type browserHandoffLookup,
  type browserHandoffRequest,
} from "@pe/agent-contracts/browser";
import { sameOpenFence, type Origin } from "@pe/agent-contracts";
import { z } from "zod";
import { hostOwnership, hostState } from "./host-ownership.ts";
import { RunRegistry } from "./run-registry.ts";
import { openBrowserProxy, type BrowserProxy } from "./chat-browser-proxy.ts";
import { launchContentBrowser } from "./chat-browser-launch.ts";
import { readGatewaySettings } from "./engine/gateway-settings.ts";
import { paneOpening, type NativeViews } from "./page-native-view.ts";
import { listControlledSessions } from "./revit-window-capture.ts";
import { runSdkBoundary } from "./sdk-session.ts";

const closed = { state: "closed" } as const;
const expired = { ...closed, reason: "expired" } as const;
const handoffLifetimeMs = 60 * 60 * 1000;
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
  | { state: typeof personHasControl; request: BrowserHandoff }
  | { state: typeof handedBack; request: BrowserHandoff };
type Window = {
  origin: Origin;
  thread: string;
  startup: ReturnType<typeof launchContentBrowser>;
  proxy: Promise<BrowserProxy>;
  control?: Control;
  targetId?: string;
  busy: boolean;
  closing?: Promise<void>;
  handbackPending?: Promise<void>;
  expiresAt?: number;
};
type Pane = {
  origin: Origin;
  startup: Promise<ReturnType<NativeViews["bind"]>>;
  busy: boolean;
  disclosed?: readonly PaneIntent["control"][];
};

function makeChatBrowser(
  runs: RunRegistry["Service"],
  home: string,
  profile: string,
  hostOrigins: () => readonly string[],
  attachPane?: (input: RevitPaneSelector, isOpen: () => boolean) => Pane["startup"],
) {
  // The retained browser profile belongs to the local Windows coworker. Chromium leases its
  // profile exclusively, so a second chat receives a busy result until the first window closes.
  let window: Window | undefined;
  let pane: Pane | undefined;
  let ended = false;
  let signingOut = false;
  const handoffs = new Map<
    string,
    {
      request: BrowserHandoff;
      turn: string;
      outcome?: "resumed" | "expired";
    }
  >();

  function close(owned: Window) {
    if (owned.closing) return owned.closing;
    owned.closing = owned.startup
      .then(
        ({ browser }) => browser.close(),
        () => undefined,
      )
      .finally(async () => {
        await owned.proxy.then(
          (proxy) => proxy.close(),
          () => undefined,
        );
        if (window === owned) window = undefined;
      });
    return owned.closing;
  }
  function retire(owned: Window) {
    void close(owned).catch(() => {
      console.warn("Pea could not confirm that its browser closed.");
    });
  }
  function closePane(owned: Pane) {
    if (pane === owned) pane = undefined;
  }
  async function actInPane(owned: Pane, origin: Origin, command: BrowserCommand) {
    if (!sameRun(owned.origin, origin) || owned.origin.run?.attempt !== origin.run?.attempt)
      return refuse("The PE Tools pane belongs to another turn.");
    if (command.kind === "close") {
      closePane(owned);
      return closed;
    }
    if (owned.busy) return refuse("The PE Tools pane is finishing another action.");
    const click =
      command.kind === "act" &&
      command.input.action === "click" &&
      typeof command.input.target !== "string"
        ? command.input.target
        : undefined;
    if (command.kind !== "snapshot" && !click)
      return refuse(
        "Use browser_snapshot and click in the current PE Tools Page, or close its attachment.",
      );
    owned.busy = true;
    try {
      const attached = await owned.startup;
      const controls = attached?.controls();
      if (!attached || !controls || pane !== owned)
        return refuse("The PE Tools pane changed. Open it again.");
      const state = { state: agentHasControl, actor: attached.actor };
      if (!click) {
        owned.disclosed = controls;
        return { ...state, nodes: controls.map(({ name }) => ({ role: "button", name })) };
      }
      const matching = owned.disclosed?.filter(({ name }) => name === click.name);
      if (matching?.length !== 1 || (click.role && click.role !== "button"))
        return refuse("Snapshot the pane and name one disclosed button.");
      return { ...state, ...(await attached.press(origin, matching[0]!)) };
    } catch {
      return refuse("Pea could not confirm this press. Check its receipt before pressing again.");
    } finally {
      owned.busy = false;
    }
  }
  const unsubscribe = runs.subscribe(() => {
    if (pane && !runs.isOpen(pane.origin)) closePane(pane);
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
    async signOut() {
      if (window || signingOut)
        return { ok: false, text: "Close Pea’s browser before signing out." };
      signingOut = true;
      try {
        const current = await lstat(profile).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (current) {
          const resolved = await realpath(profile);
          if (!current.isDirectory() || resolved !== resolve(profile))
            return { ok: false, text: "Pea’s browser profile is outside its expected folder." };
          const lockPath = profile + ".pe-browser.lock";
          const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") return undefined;
            throw error;
          });
          if (!lock) return { ok: false, text: "Close Pea’s browser before signing out." };
          try {
            // Chrome owns the profile format. Keep its launch lease until the directory is gone.
            await rm(resolved, { recursive: true });
          } finally {
            await lock.close();
            await rm(lockPath);
          }
        }
        return { ok: true, text: "Pea’s browser is signed out of all sites." };
      } catch {
        return { ok: false, text: "Pea couldn’t remove its browser profile. Try again." };
      } finally {
        signingOut = false;
      }
    },
    async closeThread(thread: string) {
      if (pane?.origin.run?.thread === thread) {
        closePane(pane);
        return true;
      }
      if (window?.thread !== thread) return false;
      await close(window);
      return true;
    },
    async shutdown() {
      ended = true;
      unsubscribe();
      pane = undefined;
      if (window) await close(window);
    },
    async handoffStatus(input: z.infer<typeof browserHandoffLookup>) {
      const record =
        "handoff" in input
          ? handoffs.get(input.handoff)
          : [...handoffs.values()].find(
              (item) => item.request.thread === input.thread && item.turn === input.turn,
            );
      if (!record || record.request.thread !== input.thread) return closed;
      const terminal = () =>
        record.outcome === "resumed"
          ? { state: handedBack, request: record.request }
          : record.outcome === "expired"
            ? expired
            : closed;
      const owned = window;
      const active = () => {
        const control = owned?.control;
        return !owned?.closing &&
          control &&
          "request" in control &&
          control.request === record.request
          ? control
          : undefined;
      };
      if (!owned || !active()) return terminal();
      const stillOpen = await tabStillOpen(owned);
      const control = active();
      if (!control) return terminal();
      if (!stillOpen) {
        retire(owned);
        return terminal();
      }
      return { state: control.state, request: control.request };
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
      if (held.state === personHasControl) {
        owned.busy = true;
        try {
          const { browser } = await owned.startup;
          const lease = await browser.page({ targetId: owned.targetId });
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
    prepareHandback({ thread, handoff }: z.infer<typeof browserHandoffRequest>) {
      const owned = window;
      const held = owned?.control;
      if (
        owned?.thread !== thread ||
        owned.closing ||
        held?.state !== personHasControl ||
        held.request.handoff !== handoff ||
        owned.busy ||
        owned.handbackPending
      )
        return undefined;
      const { promise, resolve } = Promise.withResolvers<void>();
      owned.handbackPending = promise;
      return (sent: boolean) => {
        if (owned.handbackPending !== promise) return closed;
        owned.handbackPending = undefined;
        const current = !owned.closing && owned.control === held;
        if (current && sent) {
          owned.control = { ...held, state: handedBack };
          owned.expiresAt = Date.now() + handoffLifetimeMs;
        }
        resolve();
        return current ? { state: sent ? handedBack : personHasControl } : closed;
      };
    },
    async agent(origin: Origin, command: BrowserCommand) {
      const grant = runs.browserGrant(origin);
      const run = origin.run;
      if (ended || !run || origin.caller.kind !== "pea" || !grant)
        return refuse("Pea’s browser requires a turn sent by the person at this computer.");
      if (pane) return actInPane(pane, origin, command);
      if (command.kind === "open" && command.input.revitPane) {
        if (!attachPane) return refuse("Revit is unavailable on this host.");
        if (window) return refuse("Close Pea’s website tab before attaching to the PE Tools pane.");
        const owned: Pane = {
          origin,
          startup: attachPane(command.input.revitPane, () => pane === owned && runs.isOpen(origin)),
          busy: true,
        };
        pane = owned;
        try {
          const attached = await owned.startup;
          if (!attached || pane !== owned) {
            closePane(owned);
            return refuse(
              "Show the bound Page in the registered PE Tools pane of the controlled Revit session.",
            );
          }
          return {
            state: agentHasControl,
            actor: attached.actor,
            document: attached.document,
          };
        } catch {
          closePane(owned);
          return refuse("Pea could not verify the controlled Revit session.");
        } finally {
          owned.busy = false;
        }
      }
      const { thread, turn } = run;
      let owned = window;
      if (command.kind === "open" && !owned && command.input.url) {
        if (signingOut) return refuse("Pea is signing out of its browser. Try again shortly.");
        const proxy = openBrowserProxy(() => {
          const { firm, override } = readGatewaySettings(hostState());
          return [...hostOrigins(), firm, override];
        });
        owned = {
          origin,
          thread,
          busy: true,
          proxy,
          startup: proxy.then((relay) =>
            launchContentBrowser(
              relay,
              { mode: "visible", home, profile },
              join(dirname(profile), "pea-downloads"),
            ),
          ),
        };
        window = owned;
        try {
          const { page } = await owned.startup;
          if (owned.closing) return closed;
          owned.targetId = page.targetId;
          owned.control = { state: agentHasControl, page };
          const result = await navigate(page, command.input.url, await proxy);
          return { state: agentHasControl, targetId: page.targetId, ...result };
        } catch {
          await close(owned);
          return refuse("Pea could not open its browser window.");
        } finally {
          owned.busy = false;
        }
      }
      if (!owned) return command.kind === "close" ? closed : refuse("Open Pea's browser first.");
      if (owned.thread !== thread) return refuse("Pea's browser is in use by another chat.");
      if (
        command.kind === "resume" &&
        grant.handoff &&
        owned.control?.state === personHasControl &&
        owned.control.request.handoff === grant.handoff
      )
        await owned.handbackPending;
      if (owned.closing) return closed;
      if (!runs.isOpen(origin)) return refuse("This turn has ended.");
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
          grant.handoff !== control.request.handoff ||
          sameRun(owned.origin, origin)
        )
          return refuse("Resume the browser from the turn started by the handback.", control.state);
        owned.busy = true;
        try {
          const { browser } = await owned.startup;
          const tab = (await browser.targets()).find(({ id }) => id === owned.targetId);
          if (!tab) throw Error("The original tab was closed.");
          const page = await browser.page({ targetId: tab.id });
          if (owned.closing) return closed;
          owned.origin = origin;
          owned.control = { state: agentHasControl, page };
          const record = handoffs.get(control.request.handoff);
          if (record) record.outcome = "resumed";
          return { state: agentHasControl, targetId: page.targetId, url: publicUrl(tab.url) };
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
            return {
              state: control.state,
              targetId: page.targetId,
              ...(await snapshot(page)),
              blockedRequest: (await owned.proxy).refusal(),
            };
          case "act":
            return { state: control.state, ...(await act(page, command.input, await owned.proxy)) };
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
            owned.control = { state: personHasControl, request };
            const record: {
              request: BrowserHandoff;
              turn: string;
              outcome?: "resumed" | "expired";
            } = { request, turn };
            handoffs.set(request.handoff, record);
            owned.expiresAt = Date.now() + handoffLifetimeMs;
            const waitingForHandback = () =>
              !owned.closing &&
              owned.control &&
              "request" in owned.control &&
              owned.control.request === request;
            const watch = async () => {
              if (!waitingForHandback()) return;
              if (owned.expiresAt !== undefined && Date.now() >= owned.expiresAt) {
                record.outcome = "expired";
                retire(owned);
                return;
              }
              const stillOpen = await tabStillOpen(owned);
              if (!waitingForHandback()) return;
              if (!stillOpen) retire(owned);
              else setTimeout(watch, 1000).unref();
            };
            void watch();
            return { state: request.state, reason: request.reason };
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

async function tabStillOpen(owned: Window) {
  return owned.startup
    .then(({ browser }) => browser.targets())
    .then(
      (targets) => targets.some(({ id }) => id === owned.targetId),
      () => false,
    );
}

async function navigate(page: BrowserPage, url: string, proxy: BrowserProxy) {
  proxy.refusal();
  const result = await page.send("Page.navigate", { url });
  const blocked = proxy.refusal();
  return result.errorText || blocked
    ? { isError: true, text: blocked ?? "The browser could not load that address." }
    : { url: publicUrl(url) };
}

async function act(
  page: BrowserPage,
  input: Extract<BrowserCommand, { kind: "act" }>["input"],
  proxy: BrowserProxy,
) {
  if (input.action === "navigate") return navigate(page, input.url, proxy);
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
  const { frameTree } = await page.send("Page.getFrameTree");
  const { executionContextId } = await page.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "Pea tab snapshot",
  });
  const report = await page.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${boundedVisibleText.toString()})()`,
    timeout: 500,
    returnByValue: true,
  });
  const nodes = z.array(z.object({ role: z.string().max(32), name: z.string().max(240) })).max(200);
  return { url: publicUrl(frameTree.frame.url), nodes: nodes.parse(report.result.value) };
}

function boundedVisibleText() {
  if (!document.body) return [];
  const roles: Record<string, string> = { A: "link", BUTTON: "button", LABEL: "label" };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ALL);
  const nodes: { role: string; name: string }[] = [];
  for (let scanned = 0; scanned < 1000 && nodes.length < 200; scanned++) {
    const node = walker.nextNode();
    if (!node) break;
    if (!(node instanceof Text)) continue;
    const parent = node.parentElement;
    const name = node.substringData(0, 240).trim();
    if (!parent || !name || parent.closest("script, style, template, [aria-hidden=true]")) continue;
    if (!parent.getClientRects().length || getComputedStyle(parent).visibility !== "visible")
      continue;
    const semantic = parent.closest("[role],a,button,label,h1,h2,h3,h4,h5,h6") ?? parent;
    const role =
      semantic.getAttribute("role")?.slice(0, 32) ??
      roles[semantic.tagName] ??
      (/^H[1-6]$/.test(semantic.tagName) ? "heading" : "text");
    nodes.push({ role, name });
  }
  return nodes;
}

export class ChatBrowser extends Context.Service<ChatBrowser, ReturnType<typeof makeChatBrowser>>()(
  "pe/ChatBrowser",
) {
  static layer(hostOrigins: () => readonly string[], views?: NativeViews) {
    return Layer.effect(
      ChatBrowser,
      Effect.gen(function* () {
        const runs = yield* RunRegistry;
        const bridge = yield* RevitBridge;
        const home = hostOwnership.rootPath;
        return yield* Effect.acquireRelease(
          Effect.sync(() =>
            makeChatBrowser(
              runs,
              home,
              hostState().directory("browser", "pea-profile").path,
              hostOrigins,
              views &&
                (async (input, isOpen) => {
                  const { session, processIncarnation } = input.sdkSession;
                  const currentOpening = async () => {
                    const rows = await runSdkBoundary(
                      listControlledSessions(session).pipe(Effect.provide(NodeServices.layer)),
                    );
                    const owned =
                      rows.filter(
                        (row) =>
                          row.id === session &&
                          row.custody === "controlled" &&
                          row.process.pid === processIncarnation.pid &&
                          Date.parse(row.process.processStartUtc) === processIncarnation.startedAt,
                      ).length === 1;
                    return owned && isOpen()
                      ? paneOpening(await runSdkBoundary(bridge.list), input)
                      : null;
                  };
                  const basis = await currentOpening();
                  if (!basis || !isOpen()) return null;
                  return views.bind(
                    basis.session,
                    basis.document,
                    async () => {
                      const current = await currentOpening();
                      return (
                        isOpen() &&
                        !!current &&
                        current.session === basis.session &&
                        sameOpenFence(current.document.fence, basis.document.fence)
                      );
                    },
                    isOpen,
                  );
                }),
            ),
          ),
          (browser) =>
            Effect.tryPromise(() => browser.shutdown()).pipe(
              Effect.catch(() =>
                Effect.logWarning("Pea could not confirm that its browser closed."),
              ),
            ),
        );
      }),
    );
  }
}
