import { readFile } from "node:fs/promises";
import { defaultDownloadDir, isDailyBrowserKind, type DailyBrowserKind } from "./discover.ts";
import { BrowserError } from "./errors.ts";
import { discoverRelay } from "./relay-client.ts";
import { gestures, type GestureResult, type GestureTarget } from "./gestures.ts";
import { renderBrowserGuide } from "./guide.ts";
import { formatProtocolHelp, getProtocol } from "./protocol.ts";
import {
  attachBrowser,
  connectBrowser,
  listBrowsers,
  openBrowser,
  type BrowserSession,
} from "./session.ts";

const output = (value: unknown) => process.stdout.write(JSON.stringify(value ?? null) + "\n");

const HELP = {
  commands: [
    "guide (plain Markdown; other commands emit JSON)",
    "launch|open [--visible|--headless] [--persistent] [--profile DIR] [--profile-directory NAME] [--viewport WxH] [--executable PATH] [--id NAME] [--direct] [-- CHROME_FLAG...]",
    "attach [--browser-kind chrome|edge|helium|vivaldi] [--profile DIR] | attach --endpoint URL|PORT | attach --revit-session ID; all take [--id NAME] [--direct]",
    "list|status [SESSION]",
    "targets SESSION",
    "active SESSION",
    "focus SESSION --target TARGET",
    "stop|close SESSION",
    "help SESSION [Domain[.method]] [--schema]",
    "events SESSION --target TARGET --method Domain[.event]... [--duration-ms N]",
    "SESSION snapshot --target TARGET|--url URL [--from LINE]",
    "SESSION click|type|press|shot --target TARGET [--ref @e1 | --name TEXT [--role R] [--within CSS] | --selector CSS] [--text T] [--key K] [--out FILE] (exit 2 when blocked or mismatch)",
    "SESSION download --target TARGET [--dir DIR] [--timeout-ms N] [--click-ref @e1 | --click-name TEXT | --click-selector CSS | --url URL]",
    "SESSION Domain.method --target TARGET|--browser [--params-file FILE|--params-stdin]",
  ],
  options: ["--home DIR", "--timeout-ms N"],
};

export async function runBrowserCli(
  argv: readonly string[] = process.argv.slice(2),
  command: "pe-browser" | "pea browser" = "pe-browser",
): Promise<void> {
  const args = [...argv];

  function option(name: string): string | undefined {
    const index = args.indexOf(name);
    if (index < 0) return;
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    args.splice(index, 2);
    return value;
  }

  function optionsAll(name: string): string[] {
    const values: string[] = [];
    for (let index = args.indexOf(name); index >= 0; index = args.indexOf(name)) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
      args.splice(index, 2);
      values.push(value);
    }
    return values;
  }

  function flag(name: string): boolean {
    const index = args.indexOf(name);
    if (index < 0) return false;
    args.splice(index, 1);
    return true;
  }

  async function stdin(): Promise<string> {
    let text = "";
    for await (const chunk of process.stdin) text += String(chunk);
    return text;
  }

  async function parseParams(): Promise<Record<string, unknown>> {
    const paramsFile = option("--params-file");
    const paramsStdin = flag("--params-stdin");
    if (paramsFile && paramsStdin) throw new Error("Choose --params-file or --params-stdin");
    if (!paramsFile && !paramsStdin) return {};
    const raw = paramsFile ? await readFile(paramsFile, "utf8") : await stdin();
    const cleaned = raw.replace(/^\uFEFF/, "").trim();
    const parsed = cleaned ? (JSON.parse(cleaned) as unknown) : {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("Parameters must be a JSON object");
    return parsed as Record<string, unknown>;
  }

  function parseTarget(): GestureTarget | undefined {
    const ref = option("--ref");
    const selector = option("--selector");
    const name = option("--name");
    const role = option("--role");
    const within = option("--within");
    if (ref) return ref.startsWith("@") ? ref : `@${ref}`;
    if (selector) return selector;
    if (name !== undefined) {
      return { name, ...(role ? { role } : {}), ...(within ? { within } : {}) };
    }
    return undefined;
  }

  async function withSession<T>(
    id: string,
    home: string | undefined,
    timeoutMs: number | undefined,
    direct: boolean,
    fn: (session: BrowserSession) => Promise<T>,
  ): Promise<T> {
    const session = await connectBrowser(id, { home, timeoutMs, direct });
    try {
      return await fn(session);
    } finally {
      await session.disconnect().catch(() => undefined);
    }
  }

  async function main() {
    const ours = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    const known: string[] = JSON.stringify(HELP).match(/--[a-z-]+/g) ?? [];
    const unknown = ours.find((arg) => arg.startsWith("--") && ![...known, "--help"].includes(arg));
    if (unknown === "--unthrottled")
      throw new Error("--unthrottled was removed: every launch already runs unthrottled.");
    if (unknown)
      throw new Error(
        `Unknown option ${unknown}. Launch takes Chrome's own flags after a lone --.`,
      );

    const home = option("--home");
    const targetId = option("--target");
    const url = option("--url");
    const browserLevel = flag("--browser");
    const direct = flag("--direct");
    const timeoutText = option("--timeout-ms");
    const timeoutMs = timeoutText ? Number(timeoutText) : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new Error("--timeout-ms must be positive");

    const verb = args.shift();
    if (verb === "guide") {
      process.stdout.write(renderBrowserGuide(command).trimEnd() + "\n");
      return;
    }
    if (!verb || verb === "--help" || verb === "-h" || (verb === "help" && !args.length)) {
      output(HELP);
      return;
    }
    if (args.includes("--help") || args.includes("-h")) {
      output(HELP);
      return;
    }

    if (verb === "launch" || verb === "open") {
      const visible = flag("--visible");
      const headless = flag("--headless");
      if (visible && headless) throw new Error("Choose --visible or --headless");
      const persistent = flag("--persistent");
      const profile = option("--profile");
      const profileDirectory = option("--profile-directory");
      const executablePath = option("--executable");
      const id = option("--id");
      const viewportText = option("--viewport");
      const size = viewportText?.match(/^(\d+)x(\d+)$/);
      if (viewportText && !size) throw new Error("--viewport must be WIDTHxHEIGHT, e.g. 1600x900");
      const extra = args[0] === "--" ? args.slice(1) : args;
      const session = await openBrowser({
        id,
        home,
        mode: visible ? "visible" : headless ? "headless" : "headless",
        persistent,
        profile,
        profileDirectory,
        executablePath,
        ...(size ? { viewport: { width: Number(size[1]), height: Number(size[2]) } } : {}),
        timeoutMs,
        lifetime: "session",
        direct,
        args: extra,
      });
      output(session.info);
      await session.disconnect();
      return;
    }

    if (verb === "attach") {
      const raw = option("--endpoint");
      const revitSession = option("--revit-session");
      const profile = option("--profile");
      const rawKind = option("--browser-kind");
      let browser: DailyBrowserKind | undefined;
      if (rawKind !== undefined) {
        if (!isDailyBrowserKind(rawKind)) {
          throw new Error("--browser-kind must be one of: chrome, edge, helium, vivaldi");
        }
        browser = rawKind;
      }
      const id = option("--id");
      const autoConnect = flag("--auto-connect") || (raw === undefined && !revitSession);
      const endpoint = raw && /^\d+$/.test(raw) ? Number(raw) : raw;
      if (autoConnect && !direct && !home && !discoverRelay())
        throw new BrowserError(
          "HostUnavailable",
          "No Pe.Host is running for this product root, so nothing can hold the connection. Attached directly, the browser asks Allow again on every command. Start Pe.Host, or pass --direct to accept that.",
          { outcome: "not-sent" },
        );
      const session = await attachBrowser({
        id,
        home,
        endpoint,
        revitSession,
        browser,
        profile,
        autoConnect,
        timeoutMs,
        direct,
      });
      output(session.info);
      await session.disconnect();
      return;
    }

    if (verb === "list" || (verb === "status" && !args.length)) {
      output(await listBrowsers({ home, direct }));
      return;
    }

    if (verb === "status") {
      const id = args.shift()!;
      const sessions = await listBrowsers({ home, direct });
      const found = sessions.find((s) => s.id === id);
      if (!found) {
        throw new BrowserError("SessionNotFound", `No active browser session '${id}'`, {
          outcome: "not-sent",
        });
      }
      output(found);
      return;
    }

    if (verb === "targets") {
      const id = args.shift();
      if (!id) throw new Error("targets requires SESSION");
      await withSession(id, home, timeoutMs, direct, async (session) => {
        output(await session.targets());
      });
      return;
    }

    if (verb === "active") {
      const id = args.shift();
      if (!id) throw new Error("active requires SESSION");
      await withSession(id, home, timeoutMs, direct, async (session) => {
        output(await session.activeTab());
      });
      return;
    }

    if (verb === "focus") {
      const id = args.shift();
      if (!id) throw new Error("focus requires SESSION");
      if (!targetId) throw new Error("focus requires --target TARGET");
      await withSession(id, home, timeoutMs, direct, async (session) => {
        await session.bringToFront(targetId);
        output({ focused: true, targetId });
      });
      return;
    }

    if (verb === "stop" || verb === "close") {
      const id = args.shift();
      if (!id) throw new Error(`${verb} requires SESSION`);
      const session = await connectBrowser(id, { home, timeoutMs, direct });
      await session.close();
      output(session.info);
      return;
    }

    if (verb === "help") {
      const id = args.shift();
      if (!id) throw new Error("help requires SESSION");
      const schemaOnly = flag("--schema");
      const query = args.shift();
      await withSession(id, home, timeoutMs, direct, async (session) => {
        const proto = await getProtocol(session.info.upstreamEndpoint ?? session.info.endpoint, {
          allowBundled: true,
          client: session,
        });
        output(schemaOnly ? proto : formatProtocolHelp(proto, query));
      });
      return;
    }

    if (verb === "events") {
      const id = args.shift();
      if (!id) throw new Error("events requires SESSION");
      if (!targetId) throw new Error("events requires --target TARGET");
      const methods = optionsAll("--method");
      if (!methods.length)
        throw new Error("events requires --method, e.g. Network or Runtime.exceptionThrown");
      const durationText = option("--duration-ms");
      const durationMs = durationText ? Number(durationText) : 30_000;
      const controller = new AbortController();
      const onSig = () => controller.abort();
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      try {
        await withSession(id, home, timeoutMs, direct, async (session) => {
          const obs = await session.observe(
            { targetId, methods, durationMs, signal: controller.signal },
            (record) => output(record),
          );
          await obs.ended;
        });
      } finally {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
      }
      return;
    }

    const sessionId = verb;
    const action = args.shift();
    if (!action)
      throw new Error(`Expected an action or Domain.method after session '${sessionId}'`);

    await withSession(sessionId, home, timeoutMs, direct, async (session) => {
      if (action === "snapshot") {
        if (!targetId && !url) throw new Error("snapshot requires --target TARGET or --url URL");
        const from = Number(option("--from") ?? 0);
        const page = await session.page(targetId ? { targetId } : { create: false, url });
        try {
          output(await page.snapshot({ from }));
        } finally {
          await page.release();
        }
        return;
      }

      if (action === "download") {
        const dir = option("--dir") ?? defaultDownloadDir(home);
        const clickRef = option("--click-ref");
        const clickName = option("--click-name");
        const clickSelector = option("--click-selector");
        if (!targetId) throw new Error("download requires --target TARGET");
        const page = await session.page({ targetId });
        try {
          const trigger =
            clickRef || clickName || clickSelector
              ? async () => {
                  const target: GestureTarget = clickRef
                    ? clickRef.startsWith("@")
                      ? clickRef
                      : `@${clickRef}`
                    : clickSelector
                      ? clickSelector
                      : { name: clickName! };
                  const res = await gestures(page).click(target);
                  if (res.outcome !== "done") {
                    throw new BrowserError("GestureBlocked", `Download click ${res.outcome}`, {
                      outcome: "not-sent",
                      data: res,
                    });
                  }
                }
              : url
                ? async () => {
                    await page.send("Page.navigate", { url });
                  }
                : undefined;
          const result = await page.download(trigger, {
            downloadDir: dir,
            timeoutMs: timeoutMs ?? 60_000,
          });
          output(result);
        } finally {
          await page.release();
        }
        return;
      }

      if (action === "click" || action === "type" || action === "press" || action === "shot") {
        if (!targetId) throw new Error(`${action} requires --target TARGET`);
        const target = parseTarget();
        const text = option("--text");
        const keySpec = option("--key");
        const outFile = option("--out");
        const page = await session.page({ targetId });
        try {
          const g = gestures(page);
          let result: GestureResult;
          if (action === "click") {
            if (!target) throw new Error("click requires --ref, --name, or --selector");
            result = await g.click(target);
          } else if (action === "type") {
            if (!target) throw new Error("type requires --ref, --name, or --selector");
            if (text === undefined) throw new Error("type requires --text");
            result = await g.type(target, text);
          } else if (action === "press") {
            if (!keySpec) throw new Error("press requires --key");
            result = await g.press(keySpec, target ? { target } : {});
          } else {
            if (!outFile) throw new Error("shot requires --out FILE");
            result = await g.shot(outFile, target);
          }
          output(result);
          if (result.outcome !== "done") process.exitCode = 2;
        } finally {
          await page.release();
        }
        return;
      }

      const params = await parseParams();
      if (browserLevel) {
        output(await session.sendRaw(action, params, { timeoutMs }));
        return;
      }
      if (!targetId && !url) {
        throw new Error(`CDP call '${action}' requires --target TARGET, --url URL, or --browser`);
      }
      const page = await session.page(targetId ? { targetId, ...(url ? { url } : {}) } : { url });
      try {
        output(await page.sendRaw(action, params, { timeoutMs }));
      } finally {
        await page.release();
      }
    });
  }

  try {
    await main();
  } catch (error) {
    const payload =
      error instanceof BrowserError
        ? {
            error: error.code,
            message: error.message,
            outcome: error.outcome,
            method: error.method,
            requestId: error.requestId,
            protocolCode: error.protocolCode,
            data: error.data,
          }
        : {
            error: "Error",
            message: error instanceof Error ? error.message : String(error),
          };
    process.stderr.write(JSON.stringify(payload) + "\n");
    process.exitCode = 1;
  }
}
