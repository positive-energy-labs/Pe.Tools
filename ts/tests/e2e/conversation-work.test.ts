import { fixtureDocumentKey } from "../../packages/agent-contracts/tests/document-fixture.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { receiptBuildStamp } from "../../apps/host/src/build-stamp.ts";
import { connect, CTRL, type Page } from "./cdp.ts";
import { savedPlace } from "./saved-place.ts";
import type { CancelInput, SendInput } from "../../packages/agent-contracts/src/pea-session.ts";
import {
  workEvidence,
  CONVERSATION_THREADS,
  UNSAVED_REF,
} from "../journey-fixtures/conversation-work.fixture.ts";
import {
  documentRequestSchema,
  readingKey,
  bindWork,
  workKey,
} from "../../packages/agent-contracts/src/index.ts";

const visible = `(e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'`;
const hostRuntimeUrl = `/@fs/${fileURLToPath(import.meta.resolve("@pe/web-kernel/host/runtime")).replaceAll("\\", "/")}`;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function connectConversation(): Promise<Page> {
  const page = await connect();
  try {
    // Keep the desktop layout independent of the space available to the real Chrome window.
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1600,
      height: 900,
      mobile: false,
      deviceScaleFactor: 1,
    });
    await page.until(
      () => page.read<boolean>("innerWidth === 1600 && innerHeight === 900"),
      "1600×900 desktop viewport",
    );
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: resolve(import.meta.dirname, "../../.."),
    encoding: "utf8",
    windowsHide: true,
  }).trim();
type Network = {
  event: string;
  id?: string;
  url?: string;
  method?: string;
  status?: number;
  stream?: boolean;
  data?: string;
  build?: string;
  at: number;
};

test("chat delivery queues, resumes and interrupts with fresh Pea authority", async () => {
  const {
    CONVERSATION_WORK_ARTIFACT_DIR: dir,
    WEB_BASE_URL: base,
    CDP_PORT,
    CDP_TARGET,
  } = process.env;
  if (!dir || !base || !CDP_PORT || !CDP_TARGET)
    throw Error("Use the owned conversation-work launcher");
  const seed = JSON.parse(await readFile(join(dir, "seed.json"), "utf8"));
  const p = await connectConversation();
  const message = 'textarea[aria-label="Message"]';
  const transcript = () => p.textOf("[data-chat-transcript]");
  const header = '[data-pane-id="chat"] [data-slot="pane-actions"]';
  const subject = () => p.textOf(`${header} [data-slot="pane-subject"]`);
  const running = async () =>
    (await p.count(`${header} [role="status"] [role="img"][aria-label="Working"]`)) === 1;
  const queue = '[aria-label="Queued messages"]';
  const editorFocused = () =>
    p.read<boolean>(
      `document.activeElement === document.querySelector(${JSON.stringify(message)})`,
    );

  const type = async (prompt: string) => {
    await p.clickAt(message);
    await p.type(prompt);
  };
  const sessionAct = (
    act: "send" | "cancel",
    input: typeof SendInput.Type | typeof CancelInput.Type,
  ) =>
    p.read<{ ok: boolean; refusal?: string }>(`(async () => {
      const { hostFetch } = await import(${JSON.stringify(hostRuntimeUrl)});
      const response = await hostFetch("/pe/agent-sessions/${act}", ${JSON.stringify({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      })});
      return await response.json();
    })()`);
  let interrupt: typeof SendInput.Type | undefined;
  p.onEvent(({ method, params }) => {
    if (
      method !== "Network.requestWillBeSent" ||
      !params.request.url.endsWith("/pe/agent-sessions/send") ||
      !params.request.postData
    )
      return;
    const input: typeof SendInput.Type = JSON.parse(params.request.postData);
    if (input.delivery.kind === "interrupt") interrupt = input;
  });
  try {
    await p.open(new URL(seed.workUrl, base).href);
    await p.until(
      async () => (await p.count(message)) > 0 || (await p.has(/^Expand pea$/i)),
      "the browser loads Pea",
      60_000,
    );
    if (!(await p.count(message))) await p.click(/^Expand pea$/i);
    await p.click(/^Expand chat$/i, undefined, async () => (await p.count(message)) > 0);
    await type("Keep running until released");
    await p.click(/^Send$/);
    await p.until(
      async () => (await transcript()).includes("Keep running until released") && p.has(/^Stop$/),
      "the first turn starts and stays active",
    );
    await type("Send this after the first turn");
    await p.press("Enter", CTRL);
    await p.until(
      async () => (await p.textOf(queue)).includes("Send this after the first turn"),
      "Ctrl+Enter puts the message in the visible queue",
      8_000,
    );
    expect(await subject()).toBe("Keep running until released");
    expect(await transcript()).not.toContain("Send this after the first turn");
    await p.dump(dir, "chat-typed-title-and-queue");

    await type("Cancel this queued message");
    await p.press("Enter", CTRL);
    await p.until(
      async () => (await p.textOf(queue)).includes("Cancel this queued message"),
      "the second message queues",
    );
    await p.click(/^Cancel queued message: Cancel this queued message$/, queue);
    await p.until(
      async () => !(await p.textOf(queue)).includes("Cancel this queued message"),
      "the cancelled message leaves the queue",
    );
    await p.until(editorFocused, "cancelling returns focus to the editor");
    await writeFile(join(seed.productHome, "send-fixture-release"), "");
    await p.until(async () => {
      const text = await transcript();
      return (
        text.includes("Send this after the first turn") &&
        (text.match(/PEA_FIXTURE/g)?.length ?? 0) === 2
      );
    }, "the first turn completes before the queued message is answered");
    const delivered = await transcript();
    expect(delivered.indexOf("PEA_FIXTURE")).toBeLessThan(
      delivered.indexOf("Send this after the first turn"),
    );
    expect(delivered).not.toContain("Cancel this queued message");
    await p.dump(dir, "chat-queue-delivered");

    await type("Keep running until stopped");
    await p.press("Enter");
    await p.until(running, "the turn to stop is running");
    await type("Send this after resume");
    await p.press("Enter", CTRL);
    await p.until(
      async () => (await p.textOf(queue)).includes("Send this after resume"),
      "the follow-up queues",
    );
    await p.click(/^Stop$/);
    await p.until(
      async () =>
        (await p.textOf(queue)).includes("Send this after resume") &&
        (await p.has(/^Resume queue$/)) &&
        !(await p.has(/^Stop$/)),
      "Stop pauses the queue",
    );
    await p.dump(dir, "chat-queue-paused");
    await p.click(/^Resume queue$/);
    await p.until(async () => {
      const text = await transcript();
      return (
        text.includes("Send this after resume") && (text.match(/PEA_FIXTURE/g)?.length ?? 0) === 3
      );
    }, "Resume delivers the paused message");
    await p.until(editorFocused, "resuming returns focus to the editor");

    await type("Keep running until interrupted");
    await p.press("Enter");
    await p.until(
      async () => (await transcript()).includes("Keep running until interrupted") && running(),
      "another turn starts and stays active",
    );
    await type("fixture-pea-after-interrupt");
    await p.until(() => p.has(/^Interrupt and send$/), "the composer shows interrupt and send");
    await p.press("Enter");
    await p.until(async () => {
      const text = await transcript();
      return (
        text.includes("fixture-pea-after-interrupt") &&
        text.includes("PEA_TOOL_OK") &&
        (await running())
      );
    }, "the replacement calls a Pea tool and stays active");
    if (!interrupt || !interrupt.session) throw Error("The interrupt request was not captured");
    expect(await sessionAct("send", { ...interrupt, delivery: { kind: "queue" } })).toMatchObject({
      ok: true,
    });
    expect((await transcript()).match(/fixture-pea-after-interrupt/g)).toHaveLength(1);
    expect(await p.textOf(queue)).not.toContain("fixture-pea-after-interrupt");
    const staleOutcome = await sessionAct("send", {
      ...interrupt,
      text: "Stale window",
      draftRevision: crypto.randomUUID(),
    });
    expect(staleOutcome).toMatchObject({ ok: false, refusal: "stale" });
    if (interrupt.delivery.kind !== "interrupt") throw Error("No observed attempt");
    expect(
      await sessionAct("cancel", {
        session: interrupt.session,
        target: { run: interrupt.delivery.run, attempt: interrupt.delivery.attempt },
      }),
    ).toMatchObject({ ok: false, refusal: "stale" });
    expect(await running()).toBe(true);
    expect(await transcript()).not.toContain("Stale window");
    expect(await subject()).toBe("Keep running until released");
    await p.dump(dir, "chat-interrupt-and-send");
    await writeFile(join(seed.productHome, "interrupt-fixture-release"), "");
    await p.until(() => p.has(/^Send$/), "the replacement settles");
    await type("fixture-quota");
    await p.press("Enter");
    await p.until(running, "the quota fixture begins");
    await type("Queue after quota");
    await p.press("Enter", CTRL);
    await p.until(
      async () => (await p.textOf(queue)).includes("Queue after quota"),
      "the quota follow-up queues",
    );
    await writeFile(join(seed.productHome, "quota-fixture-release"), "");
    await p.until(() => p.has(/^Resume queue$/), "the failed turn offers Resume queue");
    await p.dump(dir, "chat-quota-paused");
    await p.click(/^Resume queue$/);
    await p.until(
      async () =>
        !(await p.textOf(queue)).includes("Queue after quota") &&
        (await transcript()).includes("Queue after quota"),
      "the queue delivers after continuation",
      30_000,
    );
    await p.dump(dir, "chat-quota-resumed");
  } catch (error) {
    await p.dump(dir, "chat-delivery-failure");
    throw error;
  } finally {
    p.close();
  }
}, 180_000);

async function pickerJourney() {
  const {
    CONVERSATION_WORK_ARTIFACT_DIR: dir,
    WEB_BASE_URL: base,
    CDP_PORT,
    CDP_TARGET,
  } = process.env;
  if (!dir || !base || !CDP_PORT || !CDP_TARGET)
    throw Error("PRECONDITION: use the owned conversation-work launcher");
  const custody = JSON.parse(await readFile(join(dir, "custody.json"), "utf8"));
  expect(custody.mode).toBe("owned-source-no-revit-no-tray");
  expect(custody.inference).toBe("substituted-t3-provider");
  expect(custody.hostSource).toMatchObject({ commit: git("rev-parse", "HEAD"), productDirty: "" });
  const seed = JSON.parse(await readFile(join(dir, "seed.json"), "utf8"));
  const draftUrl = new URL(seed.workUrl, base).href;
  const p = await connectConversation();
  try {
    const message = 'textarea[aria-label="Message"],input[aria-label="Message"]';
    const composerVisible = () =>
      p.read<boolean>(
        `[...document.querySelectorAll(${JSON.stringify(message)})].some(${visible})`,
      );
    const reveal = async () => {
      await p.until(
        async () =>
          (await composerVisible()) ||
          (await p.has(/^Expand chat$/i)) ||
          (await p.has(/^Expand pea$/i)),
        "the browser finishes loading the Pea controls",
        60_000,
      );
      if (!(await composerVisible()) && (await p.has(/^Expand pea$/i)))
        await p.click(/^Expand pea$/i);
      await p.click(/^Expand chat$/i, undefined, composerVisible);
    };
    const picker = /^Choose a model/;
    const options = '[data-list-popup] [role="listbox"]';
    const selected = /^Choose a model, current Fixture Alternate$/i;
    const shots = process.env.PE_LANES_REVIEW_SHOTS;
    const resize = (width: number) =>
      p.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        mobile: false,
        deviceScaleFactor: 1,
      });
    // The picker is one list of models under a section title per engine and payer (verdict 3b).
    const popupText = () => p.textOf("[data-list-popup]");
    const shows = async (words: string) => (await popupText()).includes(words);
    // The picker's design-system specimen on its sample machines, for review screenshots only.
    const specimen = process.env.PE_PICKER_SPECIMEN_SHOTS;
    if (specimen) {
      // The shell keeps its Desk in front of a design page below 400 px, so the narrow composer
      // is a 388 px column in the wide window; the real narrow composer is PE_LANES_REVIEW_SHOTS.
      await resize(1366);
      for (const width of [388, 1366])
        for (const machine of ["coworker", "owner", "nothing", "credit", "crowded"])
          for (const chat of ["new", "started"]) {
            await p.open(
              new URL(
                `/design-system/lanes-picker?machine=${machine}&chat=${chat}&width=${width}`,
                base,
              ).href,
            );
            await p
              .until(
                async () => (await p.count(options)) > 0,
                `the ${machine} picker opens`,
                30_000,
              )
              .finally(() => p.dump(specimen, `picker-${machine}-${chat}-${width}`));
          }
      await p.send("Emulation.clearDeviceMetricsOverride");
    }
    // Settings → Pea's specimen on its sample machines, for review screenshots only: a 388 px
    // column (the Settings pane) and the pane a 1366 px window gives it (w=0 fills the pane).
    const settingsShots = process.env.PE_SETTINGS_SHOTS;
    if (settingsShots) {
      await resize(1366);
      for (const width of [388, 0])
        for (const machine of ["coworker", "owner", "nothing", "failure"]) {
          await p.open(
            new URL(`/design-system/lanes-settings?machine=${machine}&w=${width}`, base).href,
          );
          await p
            .until(
              async () => (await p.count(`#lanes-settings-${machine} [role="listbox"]`)) > 0,
              `the ${machine} Settings specimen draws its list`,
              30_000,
            )
            .finally(() => p.dump(settingsShots, `settings-${machine}-${width || 1366}`));
        }
      await p.send("Emulation.clearDeviceMetricsOverride");
    }
    // A section that cannot answer is a sentence with a real button beside it, in the picker and
    // in Settings alike. The gesture refuses a disabled control, so this falsifies the fix sitting
    // inside an aria-disabled row (2026-11-30, "buttons should b proper buttons").
    await p.open(draftUrl);
    await reveal();
    await p.click(picker);
    await p.until(() => shows("Codex · Your key"), "the picker shows the key section");
    await p.click(/^Add API key$/, "[data-list-popup]");
    const keyField = 'input[aria-label="API key for Codex · Your key"]';
    await p.until(
      async () => (await p.count(keyField)) > 0,
      "the picker's fix opens Settings on the key field",
    );
    if (settingsShots) {
      await resize(1366);
      await p.dump(settingsShots, "settings-fixture-app-1366");
      await resize(388);
      await p.until(() => p.read<boolean>("innerWidth === 388"), "388px viewport");
      await p.dump(settingsShots, "settings-fixture-app-388");
      await p.send("Emulation.clearDeviceMetricsOverride");
    }
    await p.click(/^Cancel$/, '[aria-label="Providers"]');
    await p
      .until(async () => (await p.count(keyField)) === 0, "Cancel closes the key field")
      .catch(async (error) => {
        await p.dump(dir, "settings-key-field-after-cancel");
        throw error;
      });
    await p.click(/^Add key: Codex · Your key$/);
    await p.until(async () => (await p.count(keyField)) > 0, "Settings' own fix opens it again");
    await p.open(draftUrl);
    await reveal();
    expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
    await p.click(/^Tool: .*choose a Place$/i);
    await p.until(() => p.has(/^Settings$/i, options), "Settings appears in the tool picker");
    await p.dump(dir, "picker-sticky-tools");
    await p.press("Escape");
    if (shots) await resize(1366);
    // Where new chats start, as a fresh draft opens on it; a pick in a draft must not move it.
    const triggerLabel = () =>
      p.read<string>(
        `document.querySelector('button[aria-label^="Choose a model"]')?.getAttribute("aria-label") ?? ""`,
      );
    const startsOn = await p.until(async () => {
      const label = await triggerLabel();
      return /^Choose a model, current Fixture Mini(?:,|$)/i.test(label) ? label : undefined;
    }, "the Settings default loads in the draft");
    await p.click(picker);
    if (shots) {
      await p.until(
        () => shows("Codex · Your key"),
        "picker shows the key section that cannot answer yet",
      );
      await p.dump(shots, "1-draft-picker-1366");
      await p.press("Escape");
      await resize(388);
      await p.until(() => p.read<boolean>("innerWidth === 388"), "388px viewport");
      await p.open(draftUrl);
      await reveal();
      await p.click(picker);
      await p.until(() => shows("Codex · Your subscription"), "the narrow picker shows sections");
      await p.dump(shots, "1-draft-picker-388");
      await p.press("Escape");
      await resize(1366);
      await p.until(() => p.read<boolean>("innerWidth === 1366"), "1366px viewport");
      await p.open(draftUrl);
      await reveal();
      await p.click(picker);
    }
    // One press: the model under its section chooses engine, payer and model together.
    await p.until(() => shows("Codex · Your subscription"), "the picker shows the Codex section");
    await p.click(/^Fixture Alternate/i, options);
    await p.until(() => p.has(selected), "the draft shows its chosen model");
    if (await p.has("Open Pea settings")) await p.click(picker);

    await p.clickAt(message);
    const prompt = "Check picker persistence";
    await p.type(prompt);
    await p.click(/^send$/i);
    const firstThread = await p.until(async () => {
      const address = new URL(await p.url());
      return address.searchParams.has("thread") ? address.href : undefined;
    }, "Send creates a thread");
    await p.until(
      () =>
        p.evaluate((text) => {
          const transcript = document.querySelector("[data-chat-transcript]")?.textContent;
          return !!transcript?.includes(text) && transcript.includes("PEA_FIXTURE");
        }, prompt),
      "the fixture answers the first thread",
    );

    await p.open(draftUrl);
    await reveal();
    expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
    // The pick stayed with its draft: the next draft starts where new chats start, unmoved.
    await p.until(
      async () => (await triggerLabel()) === startsOn,
      "the next draft starts on the Settings default, not the last pick",
    );
    await p.dump(dir, "picker-sticky-new-thread");

    await p.open(firstThread);
    await reveal();
    await p.click(picker);
    await p.until(
      () =>
        p.evaluate(
          () =>
            document
              .querySelector('[data-list-popup] [role="option"][aria-selected="true"]')
              ?.textContent?.includes("Fixture Alternate") === true,
        ),
      "the first thread opens directly on its selected model",
    );
    // A started chat lists only its own section.
    expect(await shows("Codex · Your subscription")).toBe(true);
    expect(await shows("Codex · Your key")).toBe(false);
    await p.dump(dir, "picker-sticky-existing-thread");
    if (shots) await p.dump(shots, "2-started-chat-picker");
    await p.click("Open Pea settings");
    await p.until(
      () =>
        p.evaluate(() =>
          Boolean(
            document.querySelector('[aria-label="Pea providers"] button[aria-expanded="true"]'),
          ),
        ),
      "the picker opens the Pea providers section",
    );
    const address = new URL(await p.url());
    await writeFile(join(dir, "picker-sticky-settings-url.txt"), address.href);
    expect(address.pathname).toBe("/settings");
    expect(address.searchParams.get("place")).toBeTruthy();
    await p.dump(dir, "picker-sticky-settings");
    if (shots) {
      await p.waitText("Codex");
      await p.dump(shots, "3-settings-default");
      const oldChat = new URL(firstThread);
      oldChat.searchParams.set("thread", "cac00000-0000-4000-8000-000000000004");
      await p.open(oldChat.href);
      await reveal();
      await p.waitText("This chat used an earlier Codex setup. Start a new chat to continue.");
      await p.dump(shots, "4-old-chat");
      await p.click(/^New chat$/);
      await p.until(
        async () => !new URL(await p.url()).searchParams.has("thread"),
        "New chat opens a draft",
      );

      await p.open(firstThread);
      await reveal();
      const { targetId } = await p.send("Target.createTarget", { url: "about:blank" });
      const settings = await connect(Number(CDP_PORT), targetId);
      try {
        await settings.open(address.href);
        const toggle = /^Enable Pea journey fixture$/;
        await settings.click(toggle);
        await p.send("Page.bringToFront");
        await p.waitText("Switched off in Settings.");
        await p.dump(shots, "6-refusal-off");
        await p.open(draftUrl);
        await p.until(async () => {
          if (await p.has(/^Expand pea$/i)) await p.click(/^Expand pea$/i);
          if (await p.has(/^Expand chat$/i)) await p.click(/^Expand chat$/i);
          return (await p.text()).includes("Your firm must add its API key");
        }, "setup shows the engines that need attention");
        await p.dump(shots, "5-setup-nothing-ready");

        await settings.send("Page.bringToFront");
        await settings.click(toggle);
        await p.send("Page.bringToFront");
        await p.open(firstThread);
        await reveal();
        await p.until(() => p.has(selected), "Codex is ready after being enabled");
        await settings.send("Page.bringToFront");
        await settings.click(/^Pea journey fixture\b/);
        await writeFile(join(seed.productHome, "slow-provider-probe"), "");
        await settings.click(/^Refresh status$/);
        await p.send("Page.bringToFront");
        await p.waitText("Pea is still checking Codex. Try again in a moment.");
        await p.dump(shots, "6-refusal-checking");
      } finally {
        await settings.close();
        await p.send("Target.closeTarget", { targetId });
      }
    }
  } catch (error) {
    await p.dump(dir, "picker-sticky-failure").catch(() => {});
    throw error;
  } finally {
    await p.close();
  }
}

test("real conversation Work cutover retains authored cells, draft, Places and one quiet shared Reading", async () => {
  const dir = process.env.CONVERSATION_WORK_ARTIFACT_DIR;
  if (!dir) throw Error("PRECONDITION: CONVERSATION_WORK_ARTIFACT_DIR is required");
  await mkdir(dir, { recursive: true });
  const source = resolve(import.meta.dirname, "../../..");
  const { commit: head, build: sourceBuild } = receiptBuildStamp("dev", source);
  const network: Network[] = [];
  const steps: { name: string; at: string; result: string }[] = [];
  const receipt = {
    lane: "browser-source-no-revit",
    source,
    head,
    productDirty: git(
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      "ts/apps",
      "ts/packages",
    ),
    web: process.env.WEB_BASE_URL,
    port: process.env.CDP_PORT,
    target: process.env.CDP_TARGET,
    startedAt: new Date().toISOString(),
    result: "UNPROVEN",
    steps,
    coverage: {} as Record<string, unknown>,
    errors: [] as string[],
  };
  let page: Page | undefined;
  const save = async () => {
    await writeFile(join(dir, "journey-result.json"), JSON.stringify(receipt, null, 2));
    await writeFile(join(dir, "network.json"), JSON.stringify(network, null, 2));
    if (page)
      await writeFile(join(dir, "input-events.json"), JSON.stringify(page.inputEvents, null, 2));
  };
  const step = async (name: string, run: () => Promise<void>) => {
    const entry = { name, at: new Date().toISOString(), result: "running" };
    steps.push(entry);
    try {
      await run();
      expect(
        await page?.read<string[]>(
          `[...document.querySelectorAll('[role="alert"]')].filter(${visible}).map(e => e.innerText)`,
        ),
        "a completed interaction leaves no rendered crash or refusal alert",
      ).toEqual([]);
      entry.result = "passed";
      await page?.dump(dir, `${steps.length}-${name.replace(/[^a-z0-9]+/gi, "-")}`);
    } catch (error) {
      entry.result = String(error);
      throw error;
    } finally {
      await save();
    }
  };
  try {
    if (
      !process.env.WEB_BASE_URL ||
      !process.env.CDP_PORT ||
      !process.env.CDP_TARGET ||
      !process.env.PE_TOOLS_PRODUCT_HOME
    )
      throw Error(
        "PRECONDITION: WEB_BASE_URL, CDP_PORT, CDP_TARGET and PE_TOOLS_PRODUCT_HOME must name the isolated run",
      );
    if (Number(process.env.CDP_PORT) === 9292)
      throw Error("PRECONDITION: kit Chrome 9292 is protected");
    const base = new URL(process.env.WEB_BASE_URL);
    if (base.searchParams.has("demo") || base.port === "54026")
      throw Error(
        "PRECONDITION: real isolated source runtime required; parent 54026 and demo are protected",
      );
    if (receipt.productDirty) throw Error("PRECONDITION: product source has uncommitted changes");
    const custody = JSON.parse(await readFile(join(dir, "custody.json"), "utf8"));
    if (custody.mode !== "owned-source-no-revit-no-tray" || !custody.hostSource)
      throw Error(
        "PRECONDITION: fresh owned host source provenance is required, not only a client build header",
      );
    expect(custody.inference, "Send coverage must never call an external model").toBe(
      "substituted-t3-provider",
    );
    expect(custody.hostSource).toEqual({
      commit: head,
      productDirty: "",
      entry: "ts/apps/host/src/dev.ts",
      loader: "jiti/register",
    });
    const hostService = JSON.parse(await readFile(custody.service, "utf8"));
    expect(hostService.pid).toBe(custody.hostPid);
    expect(resolve(hostService.sourceRoot).toLowerCase()).toBe(source.toLowerCase());
    receipt.coverage.hostSource = {
      commit: custody.hostSource.commit,
      entry: custody.hostSource.entry,
      loader: custody.hostSource.loader,
      pid: hostService.pid,
      sourceRoot: hostService.sourceRoot,
      processStartUtc: hostService.processStartUtc,
      instanceId: hostService.instanceId,
    };
    const seed = JSON.parse(await readFile(join(dir, "seed.json"), "utf8"));
    expect(resolve(seed.productHome)).toBe(resolve(process.env.PE_TOOLS_PRODUCT_HOME));
    const initial = await workEvidence(seed.productHome);
    expect(initial).toEqual(seed.evidence);
    expect(seed.unfinished).toBe(3);
    page = await connectConversation();
    const p = page;
    const visibilityTransitions: { at: number; state: string }[] = [];
    receipt.coverage.visibilityTransitions = visibilityTransitions;
    await p.send("Runtime.addBinding", { name: "__peJourneyVisibility" });
    await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if(window===window.top) document.addEventListener('visibilitychange',()=>globalThis.__peJourneyVisibility(JSON.stringify({at:Date.now(),state:document.visibilityState})));`,
    });
    p.onEvent(({ method, params }) => {
      if (method === "Runtime.bindingCalled" && params.name === "__peJourneyVisibility")
        visibilityTransitions.push(JSON.parse(params.payload));
      if (method === "Network.requestWillBeSent") {
        const builds = Object.entries(params.request.headers ?? {})
          .filter(([key]) => key.toLowerCase() === "x-pe-web-build")
          .map(([, value]) => String(value));
        network.push({
          event: method,
          id: params.requestId,
          url: params.request.url,
          method: params.request.method,
          data:
            [
              "/pe/turn-element-names",
              "/pe/agent-sessions/send",
              "/pe/resource-subscriptions",
              "/call",
            ].includes(new URL(params.request.url).pathname) ||
            /\/prompt$|\/place$/.test(new URL(params.request.url).pathname)
              ? params.request.postData
              : undefined,
          build: builds[0],
          at: Date.now(),
        });
      } else if (method === "Network.responseReceived")
        network.push({
          event: method,
          id: params.requestId,
          url: params.response.url,
          status: params.response.status,
          stream: params.response.mimeType === "text/event-stream",
          at: Date.now(),
        });
      else if (method === "Network.eventSourceMessageReceived")
        network.push({ event: method, id: params.requestId, data: params.data, at: Date.now() });
      else if (method === "Network.loadingFailed")
        network.push({
          event: method,
          id: params.requestId,
          data: params.errorText,
          at: Date.now(),
        });
    });
    const url = (path: string) => new URL(path, base).href;
    const revealThreads = async () => {
      if (await p.has(/^Expand pea$/i)) await p.click(/^Expand pea$/i);
      if (await p.has(/^Expand threads$/i)) await p.click(/^Expand threads$/i);
    };
    const revealComposer = () =>
      p.click(/^Expand chat$/i, undefined, async () =>
        p.read<boolean>(
          `[...document.querySelectorAll('textarea[aria-label="Message"],input[aria-label="Message"]')].some(${visible})`,
        ),
      );
    const threadRow = (thread: string) =>
      `[role="listbox"][aria-label="Threads"] [role="option"][data-key="${thread}"]`;
    const pickThread = async (thread: string) => {
      await revealThreads();
      // The row's label may change after an explicit Work reference. Identity does not.
      await p.clickAt(`${threadRow(thread)} .dl-row-title`);
    };
    const openWork = async (thread: string) => {
      await revealThreads();
      await p.click("Open Fans", threadRow(thread));
    };
    const peaBesideDesk = async () =>
      new URL(await p.url()).pathname === "/pea" &&
      (await p.has(/^Fold tools$/i)) &&
      (await p.read<boolean>(`(() => {
        const root = document.querySelector('section[data-slot="pane"][data-pane-id="end"]');
        return Boolean(root && [...root.querySelectorAll('[data-route-tab]')].every(e => !e.getClientRects().length));
      })()`));
    const find = '[role="dialog"][aria-label="Find across the app"] input';
    const findFor = async (query: string) => {
      await p.press("l", CTRL);
      await p.until(async () => (await p.count(find)) === 1, "Find across the app");
      await p.press("a", CTRL);
      await p.type(query);
    };
    const goInShell = async (path: string) => {
      await findFor(path);
      await p.clickAt('[role="option"][data-key="link"]');
    };
    const openPea = async (what: string) => {
      const current = new URL(await p.url());
      const thread = current.searchParams.get("thread");
      await goInShell(thread ? `/pea?thread=${encodeURIComponent(thread)}` : "/pea");
      await p.until(peaBesideDesk, what);
    };
    const toolPicker = /^Tool: .*; choose a Place$/;
    const places = '[role="listbox"][aria-label="Places and tools"]';
    const openPlaces = async () => {
      if (await p.has(/^Expand tools$/i)) await p.click(/^Expand tools$/i);
      await p.click(toolPicker);
      await p.until(async () => (await p.count(places)) === 1, "Places and tools picker");
    };
    const choosePlace = async (label: string | RegExp) => {
      await openPlaces();
      await p.click(label, places);
    };
    const assertSelectedPlace = async (place: string) => {
      await openPlaces();
      const selected = await p.evaluate(
        (picker) =>
          [...document.querySelectorAll(`${picker} [role="option"][data-active]`)].map((option) =>
            option.getAttribute("data-key"),
          ),
        places,
      );
      expect(selected, "the picker identifies exactly one current Place").toEqual([place]);
      await p.press("Escape");
    };
    const draft = () =>
      p.evaluate(
        () =>
          [
            ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
              'textarea[aria-label="Message"],input[aria-label="Message"]',
            ),
          ].find(
            (element) =>
              element.getClientRects().length > 0 &&
              getComputedStyle(element).visibility !== "hidden" &&
              !element.closest("[inert]"),
          )?.value ?? "",
      );
    const storedDrafts = () =>
      p.evaluate(() =>
        Object.fromEntries(
          Object.entries(sessionStorage).filter(([key]) => key.startsWith("pe.composer:")),
        ),
      );
    const currentPlaceId = () =>
      p.until(
        async () => new URL(await p.url()).searchParams.get("place"),
        "the current address names a Place",
      );
    const pickThreadKeepingTool = async (thread: string) => {
      const before = new URL(await p.url());
      const place = await currentPlaceId();
      await pickThread(thread);
      await p.until(
        async () => new URL(await p.url()).searchParams.get("thread") === thread,
        "conversation changes while the current tool stays open",
      );
      const after = new URL(await p.url());
      before.searchParams.set("thread", thread);
      expect(after.pathname, "thread selection preserves the open tool").toBe(before.pathname);
      expect(
        Object.fromEntries(after.searchParams),
        "thread selection preserves target and Page",
      ).toEqual(Object.fromEntries(before.searchParams));
      expect(after.hash).toBe(before.hash);
      expect(await currentPlaceId(), "thread selection preserves the exact Place").toBe(place);
      expect(await p.has(/^Expand tools$/i)).toBe(false);
      expect(await workEvidence(seed.productHome)).toEqual(initial);
    };
    const composerIdentity = async () => {
      const located = await p.send("Runtime.evaluate", {
        expression: `[...document.querySelectorAll('textarea[aria-label="Message"],input[aria-label="Message"]')].find(${visible})`,
        returnByValue: false,
      });
      expect(located.exceptionDetails).toBeUndefined();
      const objectId = located.result.objectId;
      expect(objectId).toBeTruthy();
      try {
        return (await p.send("DOM.describeNode", { objectId })).node.backendNodeId as number;
      } finally {
        await p.send("Runtime.releaseObject", { objectId });
      }
    };
    let officeComposer: number;
    let browserPlaceId: string;
    await step("standalone tool creates no conversation and remembers its own Place", async () => {
      const before = network.length;
      await p.open(url(seed.workUrl));
      await p.send("Page.bringToFront");
      await p.until(
        async () => network.some((event) => event.build === sourceBuild),
        "standalone source hydration",
        90_000,
      );
      await p.until(
        async () =>
          p.read<boolean>(`(() => {
          const id = new URL(location.href).searchParams.get("place");
          return Boolean(id && [...document.querySelectorAll('[data-route-tab]')].some(e => e.getClientRects().length && e.getAttribute('data-route-tab') === id));
        })()`),
        "standalone browser Place identity",
      );
      browserPlaceId = await currentPlaceId();
      await assertSelectedPlace(browserPlaceId);
      expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
      expect(
        network
          .slice(before)
          .filter(
            (event) =>
              event.method === "POST" &&
              event.url &&
              /\/pe\/agent-sessions\/send$|\/scope\/|\/place$/.test(new URL(event.url).pathname),
          ),
      ).toEqual([]);
      await p.open(url(seed.takeoffsUrl));
      await p.until(
        async () =>
          p.read<boolean>(`(() => {
          const id = new URL(location.href).searchParams.get("place");
          return Boolean(id && [...document.querySelectorAll('[data-route-tab]')].some(e => e.getClientRects().length && e.getAttribute('data-route-tab') === id));
        })()`),
        "second browser Place",
      );
      expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
      await assertSelectedPlace(await currentPlaceId());
      receipt.coverage.standalone = { thread: null, browserPlaceId, hostWrites: [] };
    });
    await step("real startup and canonical sidebar", async () => {
      const started = Date.now();
      await p.open(url(`/pea?thread=${CONVERSATION_THREADS.empty}`));
      await p.send("Page.bringToFront");
      expect(await p.read("document.visibilityState")).toBe("visible");
      expect(new URL(await p.url()).searchParams.has("demo")).toBe(false);
      // A cold source Vite graph loads hundreds of modules before the device gate can read.
      // Keep that startup budget separate from the unchanged interaction/read deadlines below.
      await p.until(
        async () => network.some((event) => event.build === sourceBuild),
        "cold source client hydration and first host request",
        90_000,
      );
      receipt.coverage.startup = {
        milliseconds: Date.now() - started,
        moduleRequests: network.filter((event) => event.event === "Network.requestWillBeSent")
          .length,
      };
      await p.waitText("Office model");
      await p.waitText("3 unfinished");
      await p.waitText("Conversation without Work");
      await p.until(
        async () => network.some((event) => event.build === sourceBuild),
        "source-pinned real host request",
      );
      const builds = [...new Set(network.flatMap((event) => (event.build ? [event.build] : [])))];
      expect(builds).toEqual([sourceBuild]);
      await p.until(
        async () =>
          network.some(
            (event) =>
              event.data?.includes("Office model") && event.data.includes('"unfinished":3'),
          ),
        "canonical Work snapshot arriving through SSE",
      );
      receipt.coverage.source = { builds, browser: await p.send("Browser.getVersion") };
    });
    await step("Work from another row preserves the selected conversation", async () => {
      await openWork(CONVERSATION_THREADS.office);
      await p.until(
        async () => new URL(await p.url()).pathname === "/fans",
        "Work tool opens in current conversation",
      );
      expect(new URL(await p.url()).searchParams.get("thread")).toBe(CONVERSATION_THREADS.empty);
      expect((await savedPlace(new URL(await p.url()))).fields.contextRadiusFt).toBe(
        seed.retainedPage,
      );
      expect(await currentPlaceId()).toBe(browserPlaceId);
      await pickThreadKeepingTool(CONVERSATION_THREADS.empty);
    });
    await step("thread press preserves the open tool, target, Page and Work", async () => {
      // The row label selects a conversation; only its separate Open Fans button resumes Work.
      await pickThreadKeepingTool(CONVERSATION_THREADS.office);
    });
    await step("settled prose batches its bare ids through the real names read", async () => {
      const names = () =>
        network.filter(
          (event) => event.url && new URL(event.url).pathname === "/pe/turn-element-names",
        );
      await p.until(
        async () =>
          names().some(
            (event) => event.event === "Network.responseReceived" && event.status === 200,
          ),
        "public names read returns successfully",
      );
      const requests = names().filter((event) => event.event === "Network.requestWillBeSent");
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0]!.data!)).toEqual({
        kind: "turn-element-names",
        thread: CONVERSATION_THREADS.office,
        turnId: seed.namesTurn,
        ids: [11001, 11002],
      });
      await p.waitText("Review 11001 and 11002.");
      expect(await p.count("[data-chat-transcript] [data-subject-doc]")).toBe(0);
      receipt.coverage.turnNames = {
        ids: [11001, 11002],
        requests: requests.length,
        status: 200,
        unresolvedStayPlain: true,
        nativeTargets: [],
      };
    });
    const message = "Unsent office draft retained across tools and history";
    await step("Work opens closed saved Fans and draft survives Places collapse", async () => {
      await p.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await p.type(message);
      expect(await draft(), "trusted typing authored the draft before opening Work").toBe(message);
      const draftKey = `pe.composer:session:${CONVERSATION_THREADS.office}`;
      await p.until(async () => {
        const drafts = await storedDrafts();
        return JSON.parse(drafts[draftKey] ?? "null")?.normal.text === message;
      }, "the office draft is committed to tab storage");
      officeComposer = await composerIdentity();
      receipt.coverage.draftBeforeWork = {
        url: await p.url(),
        value: await draft(),
        backendNodeId: officeComposer,
      };
      await openWork(CONVERSATION_THREADS.office);
      await p.until(
        async () => new URL(await p.url()).pathname === "/fans",
        "saved Work URL opens",
      );
      const resumedPlace = await savedPlace(new URL(await p.url()));
      receipt.coverage.workResume = {
        expectedUrl: seed.workUrl,
        expectedTabId: browserPlaceId,
        actualUrl: await p.url(),
        resumedPlace,
      };
      expect(
        resumedPlace.fields.contextRadiusFt,
        "Work press restores the saved Place's nondefault Page",
      ).toBe(seed.retainedPage);
      expect(resumedPlace.id, "Work press preserves the exact saved Place id").toBe(browserPlaceId);
      expect(resumedPlace.document, "saved Work resumes the canonical document key").toBe(
        fixtureDocumentKey(seed.address),
      );
      await p.until(
        async () => /closed|reconnect|not open|choose.*document/i.test(await p.text()),
        "closed-document reconnect state",
      );
      // Opening Work can fit Threads by folding the chat to its rail; reveal it before reading it.
      await revealComposer();
      receipt.coverage.draftAfterWork = {
        stored: await storedDrafts(),
        visible: await draft(),
      };
      await p.until(async () => (await draft()) === message, "Work keeps the office draft visible");
      expect(await composerIdentity()).toBe(officeComposer);
      await choosePlace("View adoption");
      await p.until(
        async () => new URL(await p.url()).pathname === "/takeoffs",
        "second persisted Place",
      );
      expect(await draft()).toBe(message);
      await choosePlace(/^Fans/);
      await p.until(async () => new URL(await p.url()).pathname === "/fans", "Fans Place restored");
      await openPea("Open Pea leaves the Desk open without an active tool");
      expect(await draft()).toBe(message);
      await choosePlace(/^Fans/);
      await p.until(
        async () => new URL(await p.url()).pathname === "/fans",
        "Fans reopened from its Place",
      );
      expect(await draft()).toBe(message);
      expect(await composerIdentity()).toBe(officeComposer);
    });
    await step("expanded dock keeps Pea readable at narrow and wide viewports", async () => {
      const layouts = [];
      for (const width of [1200, 1920, 1400]) {
        await p.send("Emulation.setDeviceMetricsOverride", {
          width,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        const layout = await p.until(
          () =>
            p.read<{
              viewport: number;
              document: number;
              composer: number;
              pea: number;
              tools: number;
            } | null>(`(async () => {
              // Let the frame observe the viewport resize before measuring its settled panes.
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              const tools = document.querySelector('[data-pane-id="end"]');
              const axis = tools?.closest('[data-slot="pane-split"]')?.getAttribute('data-axis');
              if (document.documentElement.hasAttribute('data-move') || axis !== 'horizontal') return null;
              const composer = [...document.querySelectorAll('[data-chat-composer]')].find(${visible});
              return { viewport: innerWidth, document: document.documentElement.scrollWidth,
                composer: composer?.getBoundingClientRect().width ?? 0,
                pea: [...document.querySelectorAll('[data-chat="surface"]')].find(${visible})?.getBoundingClientRect().width ?? 0,
                tools: tools.getBoundingClientRect().width };
            })()`),
          `${width}px dock settles in its horizontal layout`,
        );
        expect(layout.viewport).toBe(width);
        expect(Number.isFinite(layout.composer)).toBe(true);
        expect(layout.pea, "Pea keeps its accepted pane floor").toBeGreaterThanOrEqual(280);
        expect(layout.tools, "tools keep their accepted pane floor").toBeGreaterThanOrEqual(420);
        expect(layout.document, "the dock introduces no horizontal overflow").toBeLessThanOrEqual(
          width + 1,
        );
        expect(await composerIdentity()).toBe(officeComposer);
        layouts.push(layout);
        await p.dump(dir, `viewport-${width}`);
      }
      receipt.coverage.layout = layouts;
    });
    await step("Home and Back preserve the composer", async () => {
      const thread = new URL(await p.url()).searchParams.get("thread");
      await goInShell(thread ? `/?thread=${encodeURIComponent(thread)}` : "/");
      await p.until(async () => new URL(await p.url()).pathname !== "/fans", "Home navigation");
      const history = await p.send("Page.getNavigationHistory");
      const back = history.entries[history.currentIndex - 1];
      if (!back || new URL(back.url).origin !== base.origin)
        throw Error("PRECONDITION: no journey-owned browser history entry");
      await p.send("Page.navigateToHistoryEntry", { entryId: back.id });
      await p.until(async () => new URL(await p.url()).pathname === "/fans", "Back restores Work");
      expect(await draft()).toBe(message);
      expect(await composerIdentity()).toBe(officeComposer);
    });
    await step("Find changes the tool without selecting another conversation", async () => {
      const before = await p.url();
      const beforePlace = await currentPlaceId();
      const beforeHistory = await p.send("Page.getNavigationHistory");
      const retainedEntry = beforeHistory.entries[beforeHistory.currentIndex];
      const requests = network.length;
      await findFor("View adoption");
      await p.until(
        () =>
          p.read<boolean>(`(() => {
            const tools = [...document.querySelectorAll('[role="option"][data-key^="tool:"]')].filter(${visible});
            return tools.length === 1 && tools[0].getAttribute('data-key') === 'tool:takeoffs';
          })()`),
        "Find shows View adoption as the matching tool",
      );
      await p.clickAt('[role="option"][data-key="tool:takeoffs"]');
      await p.until(
        async () => new URL(await p.url()).pathname === "/takeoffs",
        "Find opens View adoption",
      );
      expect(new URL(await p.url()).searchParams.get("thread")).toBe(CONVERSATION_THREADS.office);
      expect(
        (await savedPlace(new URL(await p.url()))).fields.contextRadiusFt,
        "Find does not carry Fans' page fields into a different tool",
      ).toBeUndefined();
      await revealComposer();
      expect(await draft()).toBe(message);
      expect(await composerIdentity()).toBe(officeComposer);
      expect(
        network
          .slice(requests)
          .filter(
            (event) =>
              event.method === "POST" &&
              event.url &&
              /\/pe\/agent-sessions\/send$|\/scope\/|\/place$/.test(new URL(event.url).pathname),
          ),
        "ordinary tool navigation creates no chat, document admission or Work association",
      ).toEqual([]);
      const history = await p.send("Page.getNavigationHistory");
      const savedIndex = history.entries.findIndex(
        (entry: { id: number }) => entry.id === retainedEntry.id,
      );
      expect(savedIndex).toBeGreaterThanOrEqual(0);
      expect(history.currentIndex).toBeGreaterThan(savedIndex);
      for (let index = history.currentIndex - 1; index >= savedIndex; index--) {
        const back = history.entries[index];
        if (!back || new URL(back.url).origin !== base.origin)
          throw Error("PRECONDITION: missing directory history entry");
        await p.send("Page.navigateToHistoryEntry", { entryId: back.id });
        await p.until(async () => {
          const reached = await p.send("Page.getNavigationHistory");
          return (
            reached.entries[reached.currentIndex]?.id === back.id && (await p.url()) === back.url
          );
        }, "one directory history move settled");
      }
      await p.until(
        async () => (await p.url()) === before,
        "Back restores the exact prior tool Place",
      );
      expect(await currentPlaceId()).toBe(beforePlace);
      expect(await draft()).toBe(message);
      expect(await composerIdentity()).toBe(officeComposer);
      expect(await workEvidence(seed.productHome)).toEqual(initial);
      receipt.coverage.directory = {
        thread: CONVERSATION_THREADS.office,
        nativeTargets: [],
        hostWrites: [],
      };
    });
    await step(
      "another conversation preserves the current tool and its selected Place",
      async () => {
        await pickThreadKeepingTool(CONVERSATION_THREADS.empty);
        await assertSelectedPlace(await currentPlaceId());
      },
    );
    await step("pasted closed Work URL reads retained Work without native target", async () => {
      const opened = Date.now();
      await p.open(url(seed.workUrl));
      expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
      const snapshot = await p.until(async () => {
        const streams = new Set(
          network
            .filter(
              (event) =>
                event.at >= opened &&
                event.event === "Network.requestWillBeSent" &&
                event.url?.includes("/pe/resources"),
            )
            .map((event) => event.id),
        );
        for (const event of network) {
          if (
            event.at < opened ||
            !streams.has(event.id) ||
            event.event !== "Network.eventSourceMessageReceived" ||
            !event.data
          )
            continue;
          const frame = JSON.parse(event.data);
          if (
            frame.kind === "snapshot" &&
            frame.value?.revision === 2 &&
            frame.value.doc?.flows?.["UniqueId:fixture-1001"]?.edit?.value === 100
          )
            return frame;
        }
        return null;
      }, "pasted route acquires its actual retained Work through SSE");
      expect(
        (await savedPlace(new URL(await p.url()))).fields.contextRadiusFt,
        "the same saved Place restores its route-local radius",
      ).toBe(seed.retainedPage);
      expect(await currentPlaceId()).toBe(browserPlaceId);
      expect(
        await p.read<string[]>(
          `[...document.querySelectorAll('[data-pane-id="end"] button[data-tone="commit"], [data-pane-id="end"] button[data-kind="commit"]')].filter(${visible}).filter(e => !e.disabled && e.getAttribute('aria-disabled') !== 'true' && !e.hasAttribute('data-disabled')).map(e => e.getAttribute('aria-label') || e.textContent)`,
        ),
      ).toEqual([]);
      expect(await workEvidence(seed.productHome)).toEqual(initial);
      receipt.coverage.closedDeepLink = {
        key: snapshot.key,
        revision: snapshot.value.revision,
        nativeTargets: [],
        enabledCommits: [],
      };
    });
    await step("offline online recovers shared Work Reading", async () => {
      await revealThreads();
      await p.waitText("Office model");
      await revealComposer();
      const streams = network.filter((event) => event.stream).length;
      await p.send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      await wait(1500);
      const online = Date.now();
      await p.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await p.until(
        async () => network.filter((event) => event.stream).length > streams,
        "shared Reading SSE reconnects",
      );
      await p.until(async () => {
        const acquired = new Set(
          network.filter((event) => event.at >= online && event.stream).map((event) => event.id),
        );
        return network.some((event) => {
          if (
            !acquired.has(event.id) ||
            event.event !== "Network.eventSourceMessageReceived" ||
            !event.data
          )
            return false;
          const frame = JSON.parse(event.data);
          return (
            frame.kind === "snapshot" &&
            frame.value?.threads?.some(
              (thread: {
                threadId: string;
                documents: { name: string }[];
                works: { id: string; unfinished: number }[];
              }) =>
                thread.threadId === CONVERSATION_THREADS.office &&
                thread.documents.some((doc) => doc.name === "Office model") &&
                thread.works.some((work) => work.id === seed.workId && work.unfinished === 3),
            )
          );
        });
      }, "reconnected stream acquires the real Office Work summary");
      await revealThreads();
      await p.waitText("Office model");
      await p.waitText("3 unfinished");
      expect(await p.count('[role="dialog"]')).toBe(0);
      await revealComposer();
    });
    await step("36 second quiet continuity and immutable Work readback", async () => {
      await wait(2000);
      const baseline = network.filter((event) => event.stream).length;
      const start = Date.now();
      for (let interval = 0; interval < 36; interval++) {
        await wait(1000);
        expect(
          network.filter((event) => event.stream).length,
          "quiet route must not reacquire SSE",
        ).toBe(baseline);
      }
      expect(
        network.filter(
          (event) =>
            event.at >= start &&
            event.method === "PUT" &&
            event.url &&
            new URL(event.url).pathname === "/pe/places",
        ),
        "quiet route does not write Places",
      ).toEqual([]);
      const after = await workEvidence(seed.productHome);
      expect(after).toEqual(initial);
      const flows = after.find((work) => work.record.targetKey === seed.workId)!.record.value.doc
        .flows;
      expect(Object.keys(flows).sort()).toEqual([
        "UniqueId:fixture-1001",
        "UniqueId:fixture-1002",
        "UniqueId:fixture-1003",
      ]);
      expect(flows["UniqueId:fixture-1002"].edit).toMatchObject({ value: 220, by: "pea", base: 1 });
      await writeFile(join(dir, "work-readback.json"), JSON.stringify(after, null, 2));
      receipt.coverage.quiet = {
        milliseconds: Date.now() - start,
        sseResponses: baseline,
      };
    });
    await step(
      "closed unsaved Work stays visible and bound only to its original lifetime",
      async () => {
        await pickThreadKeepingTool(CONVERSATION_THREADS.unsaved);
        const opened = Date.now();
        await openWork(CONVERSATION_THREADS.unsaved);
        const unsavedKey = fixtureDocumentKey(UNSAVED_REF);
        const request = await p.until(async () => {
          const current = new URL(await p.url());
          const place = current.searchParams.get("place");
          if (current.pathname !== "/fans" || !place) return null;
          const parsed = documentRequestSchema.safeParse({
            kind: "document",
            key: (await savedPlace(current)).document,
          });
          return parsed.success && parsed.data.key === unsavedKey ? parsed.data : null;
        }, "retained unsaved Work opens at its exact original lifetime");
        expect(request).toEqual({ kind: "document", key: unsavedKey });
        const expectedKey = readingKey({
          kind: "work",
          ...bindWork("fans", unsavedKey),
        });
        await p.until(
          async () =>
            network.some((event) => {
              if (
                event.at < opened ||
                event.event !== "Network.eventSourceMessageReceived" ||
                !event.data
              )
                return false;
              const frame = JSON.parse(event.data);
              return (
                frame.kind === "snapshot" &&
                frame.key === expectedKey &&
                frame.value?.doc?.flows?.["UniqueId:fixture-1002"]?.edit?.value === 220 &&
                frame.value.doc.flows["UniqueId:fixture-1002"].edit.by === "pea"
              );
            }),
          "unsaved Work reading uses the exact original lifetime and retains the latest shared cell",
        );
        await p.waitText("Work is kept, read-only, while its document is closed.");
        await p.waitText("3 unfinished");
        expect(await workEvidence(seed.productHome)).toEqual(initial);
        receipt.coverage.unsaved = {
          target: request,
          readingKey: expectedKey,
          workId: seed.unsavedWorkId,
          nativeTargets: [],
        };
      },
    );
    await step("first Send creates one chat without replacing the current tool", async () => {
      await p.open(url(seed.workUrl));
      await revealComposer();
      await p.until(async () => p.has(/^send$/i), "standalone composer send control");
      expect(new URL(await p.url()).searchParams.has("thread")).toBe(false);
      const before = network.length;
      await p.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await p.type("pid");
      await p.until(
        () =>
          p.evaluate(() => {
            const send = document.querySelector<HTMLButtonElement>('button[aria-label="send" i]');
            return send !== null && send.getAttribute("aria-disabled") !== "true" && !send.disabled;
          }),
        "the real Send control reports ready",
      );
      await p.click(/^send$/i);
      const thread = await p.until(
        async () => new URL(await p.url()).searchParams.get("thread"),
        "first Send publishes a real conversation",
      );
      expect(new URL(await p.url()).pathname).toBe("/fans");
      await p.waitText("PID=");
      expect(
        network
          .slice(before)
          .filter(
            (event) =>
              event.event === "Network.requestWillBeSent" &&
              event.method === "POST" &&
              event.url &&
              new URL(event.url).pathname === "/pe/agent-sessions/send",
          ),
      ).toHaveLength(1);
      expect(await workEvidence(seed.productHome)).toEqual(initial);
      receipt.coverage.firstSend = {
        thread,
        created: 1,
        retainedPath: "/fans",
        inference: "substituted-t3-provider",
      };
      await p.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await p.type("route-cutover-pages");
      await p.click(/^send$/i);
      await p.waitText("See the readiness breakdown");
      await p.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await p.type("Keep this draft while I read the report");
      const pageDraft = await draft();
      const pageComposer = await composerIdentity();
      const beforePages = await p.url();
      const pageHistory = await p.send("Page.getNavigationHistory");
      const returnEntry = pageHistory.entries[pageHistory.currentIndex];
      const origin = await p.evaluate(() => performance.timeOrigin);
      const fansPlace = await currentPlaceId();
      const pages = [
        { slug: "chadds-duct-readiness", label: "See the readiness breakdown" },
        { slug: "chadds-duct-detail", label: "See the detail" },
        { slug: "chadds-duct-readiness", label: "See the readiness breakdown" },
      ];
      const pageIds: string[] = [];
      for (const { slug, label } of pages) {
        const framePath = `/pages/${slug}/`;
        // An inline link can wrap around a line break. Activate the focused link with Enter.
        await p.until(
          () =>
            p.evaluate((name) => {
              const links = document.querySelectorAll<HTMLAnchorElement>(
                "[data-chat-transcript] a[href]",
              );
              const link = [...links].find(
                (anchor) => anchor.getClientRects().length && anchor.innerText.trim() === name,
              );
              link?.focus();
              return link !== undefined && document.activeElement === link;
            }, label),
          `focus the visible Page link "${label}"`,
        );
        await p.press("Enter");
        await p.until(
          () =>
            p.evaluate((pageSlug) => {
              const frame = document.querySelector<HTMLIFrameElement>(
                `iframe[title="Page ${pageSlug}"]`,
              );
              return Boolean(frame?.getClientRects().length);
            }, slug),
          "the sandboxed Page frame is visible inside the tool viewer",
        );
        expect(new URL(await p.url()).origin).toBe(base.origin);
        expect(new URL(await p.url()).pathname).toBe("/page");
        expect(new URL(await p.url()).searchParams.get("thread")).toBe(thread);
        expect(new URL(await p.url()).searchParams.has("target")).toBe(false);
        const rawFrame = await p.evaluate((pageSlug) => {
          const frame = document.querySelector<HTMLIFrameElement>(
            `iframe[title="Page ${pageSlug}"]`,
          );
          return frame?.getAttribute("src") ?? null;
        }, slug);
        const frame = new URL(rawFrame ?? "", base);
        expect(frame.searchParams.get("peRuntimeService")).toBeTruthy();
        frame.searchParams.delete("peRuntimeService");
        // A model-written Page link carries the Page only: its `?scope=all#airflow` stays behind.
        expect(frame.pathname + frame.search + frame.hash).toEqual(framePath);
        expect(await p.evaluate(() => performance.timeOrigin)).toBe(origin);
        expect(await composerIdentity()).toBe(pageComposer);
        expect(await draft()).toBe(pageDraft);
        pageIds.push(await currentPlaceId());
      }
      expect(pageIds[0]).not.toBe(pageIds[1]);
      expect(pageIds[2]).toBe(pageIds[0]);
      expect(
        await p.evaluate(
          () =>
            document.querySelector<HTMLAnchorElement>('a[href="https://example.invalid/reference"]')
              ?.href ?? null,
        ),
      ).toBe("https://example.invalid/reference");
      await p.send("Page.navigateToHistoryEntry", { entryId: returnEntry.id });
      await p.until(
        async () => (await p.url()) === beforePages,
        "Back returns to the original Fans Page",
      );
      expect(await currentPlaceId()).toBe(fansPlace);
      expect(await draft()).toBe(pageDraft);
      expect(await workEvidence(seed.productHome)).toEqual(initial);
      receipt.coverage.pageLinks = {
        hostOrigin: `http://127.0.0.1:${hostService.port}`,
        pages: pages.map(({ slug }) => slug),
        pageIds,
        thread,
        sameDocument: true,
        draftRetained: true,
      };
      await pickThreadKeepingTool(thread);
      await openPea("explicit Open Pea keeps the newly issued conversation");
      await revealComposer();
      await p.clickAt('textarea[aria-label="Message"],input[aria-label="Message"]');
      await p.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        modifiers: 2,
        windowsVirtualKeyCode: 65,
      });
      await p.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "a",
        code: "KeyA",
        modifiers: 2,
        windowsVirtualKeyCode: 65,
      });
      await p.type("route-cutover-open");
      await p.click(/^send$/i);
      const place = await p.until(async () => {
        const address = new URL(await p.url());
        return address.pathname === "/pods" ? address.searchParams.get("place") : null;
      }, "explicit Pea context opens its saved Pods Place");
      expect(new URL(await p.url()).searchParams.get("thread")).toBe(thread);
      await p.waitText(`route-cutover-rendered ${place}`);
      expect(await savedPlace(new URL(await p.url()))).toMatchObject({
        route: "pods",
        fields: { runs: "pod" },
      });
      expect(await workEvidence(seed.productHome)).toEqual(initial);
      receipt.coverage.explicitPeaOpen = {
        thread,
        route: "pods",
        place,
        acquisition: "host view.open and view.set saved the Place",
        inference: "substituted-t3-provider",
        nativeTargets: [],
      };
      const window = await p.send("Browser.getWindowForTarget", {
        targetId: process.env.CDP_TARGET,
      });
      const beforeHide = Date.now();
      let shownAt = 0;
      try {
        await p.send("Browser.setWindowBounds", {
          windowId: window.windowId,
          bounds: { windowState: "minimized" },
        });
        await p.until(
          async () =>
            visibilityTransitions.some(
              (event) => event.at >= beforeHide && event.state === "hidden",
            ),
          "Chrome reports the window hidden",
        );
      } finally {
        shownAt = Date.now();
        await p.send("Browser.setWindowBounds", {
          windowId: window.windowId,
          bounds: { windowState: "normal" },
        });
        await p.send("Page.bringToFront");
      }
      await p.until(
        async () =>
          network.some(
            (event) =>
              event.at >= shownAt &&
              event.method === "POST" &&
              event.url &&
              new URL(event.url).pathname === "/pe/resource-subscriptions" &&
              (JSON.parse(event.data ?? "{}").add ?? []).some(
                (key: { kind: string; session?: string }) =>
                  key.kind === "agent-session" && key.session === thread,
              ) &&
              network.some(
                (response) =>
                  response.id === event.id &&
                  response.event === "Network.responseReceived" &&
                  response.status !== undefined &&
                  response.status >= 200 &&
                  response.status < 300,
              ),
          ) && !(await p.text()).includes("Session reading disconnected"),
        "showing the window refreshes the thread and clears the stale alert",
      );
      expect(new URL(await p.url()).searchParams.get("place")).toBe(place);
      receipt.coverage.visibility = { place, threadRefreshedOnShow: true };
    });
    expect(
      network.filter(
        (event) =>
          event.method === "POST" && event.url && new URL(event.url).pathname.endsWith("/actions"),
      ),
      "journey must not admit an effect",
    ).toEqual([]);
    const hostReads = network
      .filter(
        (event) =>
          event.event === "Network.requestWillBeSent" &&
          event.method === "POST" &&
          event.url &&
          new URL(event.url).pathname === "/call",
      )
      .map((event) => JSON.parse(event.data ?? "null") as unknown);
    // Only the host-local Pod inventory may be read through /call in this no-Revit journey.
    for (const call of hostReads)
      expect(call, "only the host-local Pod inventory may be read").toEqual({ key: "pod.list" });
    receipt.coverage.hostReads = hostReads;
    expect(network.some((event) => event.stream && event.url?.includes("/pe/resources"))).toBe(
      true,
    );
    expect(git("rev-parse", "HEAD"), "source HEAD stayed fixed throughout the drive").toBe(head);
    expect(
      git("status", "--porcelain", "--untracked-files=all", "--", "ts/apps", "ts/packages"),
      "product source stayed committed throughout the drive",
    ).toBe("");
    receipt.result = "PROVEN_BROWSER_SOURCE";
  } catch (error) {
    receipt.result = String((error as Error).message).startsWith("PRECONDITION:")
      ? "UNPROVEN_PRECONDITION"
      : "FALSIFIED_BROWSER";
    receipt.errors.push(String((error as Error).stack ?? error));
    await page?.dump(dir, "failure").catch((failure) => receipt.errors.push(String(failure)));
    throw error;
  } finally {
    if (page) {
      await page
        .send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        })
        .catch(() => {});
      receipt.errors.push(...page.errors);
      await page.close();
    }
    await save();
  }
});

// Direct HTTP boundary drive complements the trusted-input conversation journey above.
// Only production transport modules run in the browser; expectations stay literal here.
test("persisted Work edit, stale writer, subject switch and undo share the real HTTP feed", async () => {
  const dir = process.env.CONVERSATION_WORK_ARTIFACT_DIR!;
  const home = process.env.PE_TOOLS_PRODUCT_HOME!;
  const custody = JSON.parse(await readFile(join(dir, "custody.json"), "utf8"));
  if (
    custody.mode !== "owned-source-no-revit-no-tray" ||
    custody.hostSource?.commit !== git("rev-parse", "HEAD") ||
    custody.target !== process.env.CDP_TARGET ||
    custody.browserPort !== Number(process.env.CDP_PORT)
  )
    throw Error("PRECONDITION: HTTP mutation requires this launcher's owned source custody");
  const page = await connectConversation();
  const checkpoints: unknown[] = [];
  const target = fixtureDocumentKey("C:/Models/Office.rvt");
  const other = fixtureDocumentKey("C:/Models/Annex.rvt");
  const scope = bindWork("fans", target);
  const route = (target: string, operation = "") =>
    `/pe/route-state/fans${operation ? `/${operation}` : ""}?target=${encodeURIComponent(target)}`;
  const request = (target: string, operation = "", body?: unknown) =>
    // Keep the browser import in source text: Vite rewrites imports inside serialized callbacks.
    page.read<{ status: number; body: ReturnType<typeof JSON.parse> }>(`(async () => {
      const { hostFetch } = await import(${JSON.stringify(hostRuntimeUrl)});
      const response = await hostFetch(${JSON.stringify(route(target, operation))}, ${body === undefined ? "undefined" : JSON.stringify({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })});
      return {status: response.status, body: await response.json()};
    })()`);
  const frames = () =>
    page.read<
      {
        kind: string;
        snapshot?: { revision?: number };
        ack?: { revision?: number; base?: number };
      }[]
    >("globalThis.__workJourney?.frames ?? []");
  const subscribe = async () => {
    await page.read(`(async () => {
      const { createWorkFeedClient } = await import('/src/shell/work-feed-client.ts');
      const { publicRoutes } = await import('/src/route/route-discovery.ts');
      const admission = publicRoutes.get('fans').work.admission;
      globalThis.__workJourney?.close();
      const state = globalThis.__workJourney = { frames: [], close: () => {} };
      state.close = createWorkFeedClient().open({route:'fans',fingerprint:admission.fingerprint,key:${JSON.stringify(scope)},target:null,subject:null}).subscribe(frame => state.frames.push(frame), () => {});
    })()`);
  };
  try {
    await page.open(new URL("/pea", process.env.WEB_BASE_URL).href);
    await page.send("Page.bringToFront");
    await page.until(
      () => page.count("[data-app-content]"),
      "real source shell for the HTTP witness",
    );
    const initial = await request(target);
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      revision: 2,
      doc: { flows: { "UniqueId:fixture-1001": { edit: { value: 100 } } } },
    });
    const otherBefore = await request(other);
    expect(otherBefore.status).toBe(200);
    expect(otherBefore.body).toMatchObject({ revision: 0 });
    const before = await workEvidence(home);
    await subscribe();
    await expect
      .poll(async () => (await frames()).some((frame) => frame.kind === "ready"), {
        timeout: 20_000,
      })
      .toBe(true);
    const patch = {
      path: ["flows", "UniqueId:fixture-1001", "edit"],
      value: { value: 175, ref: "HTTP journey" },
    };
    const edit = {
      patches: [patch],
      expectedRevision: 2,
      press: "http-work-edit",
    };
    // Anonymous loopback is read-only, even with a forged author in the body.
    const anonymous = await fetch(new URL(route(target, "apply"), process.env.WEB_BASE_URL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...edit,
        patches: [{ ...patch, value: { ...patch.value, by: "pea" } }],
      }),
    });
    expect(anonymous.status).toBe(403);
    expect(await workEvidence(home)).toEqual(before);
    const applied = await request(target, "apply", edit);
    expect(applied.body).toMatchObject({ ok: true, write: { by: "human", base: 2, revision: 3 } });
    expect((await request(target)).body).toMatchObject({
      revision: 3,
      doc: { flows: { "UniqueId:fixture-1001": { edit: { value: 175, by: "human" } } } },
    });
    await expect
      .poll(
        async () =>
          (await frames()).some((frame) => frame.kind === "ack" && frame.ack?.revision === 3),
        { timeout: 20_000 },
      )
      .toBe(true);
    const savedEdit = await workEvidence(home);
    expect(savedEdit).not.toEqual(before);
    expect(
      savedEdit.find((row) => row.record.targetKey === workKey(scope))?.record.value,
    ).toMatchObject({
      revision: 3,
      doc: { flows: { "UniqueId:fixture-1001": { edit: { value: 175 } } } },
    });
    checkpoints.push({ step: "persisted-edit", applied, persisted: savedEdit });
    const stale = await request(target, "apply", {
      ...edit,
      patches: [
        {
          path: ["flows", "UniqueId:fixture-1001", "edit"],
          value: { value: 999, ref: "stale writer" },
        },
      ],
      press: "stale-other-tab",
    });
    expect(stale.body).toMatchObject({ ok: false, code: "stale_revision" });
    expect(await workEvidence(home)).toEqual(savedEdit);
    // A different subject sees neither the edit nor the office's revision.
    expect(await request(other)).toEqual(otherBefore);
    await page.reload();
    await page.until(
      () => page.count('textarea[aria-label="Message"],input[aria-label="Message"]'),
      "composer reopens after reload",
    );
    expect((await request(target)).body).toMatchObject({
      revision: 3,
      doc: { flows: { "UniqueId:fixture-1001": { edit: { value: 175 } } } },
    });
    await subscribe();
    await expect
      .poll(
        async () =>
          (await frames()).some(
            (frame) => frame.kind === "ready" && frame.snapshot?.revision === 3,
          ),
        { timeout: 20_000 },
      )
      .toBe(true);
    // The Timeline's step door (ADR 0042): read the step the host offers this person, send it back.
    const works = [(await request(target)).body.handle.key];
    const timeline = await page.read<{ value?: { data?: { undo?: unknown } } }>(`(async () => {
      const { hostFetch } = await import(${JSON.stringify(hostRuntimeUrl)});
      const read = ${JSON.stringify({ read: "work.timeline", args: { works }, subscription: "http-journey-undo", generation: 0 })};
      const post = (body) => hostFetch('/pe/reads/value', { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const shown = await (await post(read)).json();
      await post({ ...read, release: true });
      return shown;
    })()`);
    expect(timeline.value?.data?.undo, "the Timeline offers the person's edit").toMatchObject({
      revision: 3,
    });
    const undone = await request(target, "history", {
      direction: "undo",
      works,
      expected: timeline.value!.data!.undo,
    });
    expect(undone.body).toMatchObject({
      ok: true,
      write: { by: "human", kind: "restore", base: 3, revision: 4 },
    });
    expect((await request(target)).body.doc).toEqual(initial.body.doc);
    await expect
      .poll(
        async () =>
          (await frames()).some((frame) => frame.kind === "ack" && frame.ack?.revision === 4),
        { timeout: 20_000 },
      )
      .toBe(true);
    const restored = await workEvidence(home);
    expect(
      restored.find((row) => row.record.targetKey === workKey(scope))?.record.value,
    ).toMatchObject({ revision: 4, doc: initial.body.doc });
    expect(await request(other)).toEqual(otherBefore);
    expect(page.errors, "HTTP journey has no uncaught browser exceptions").toEqual([]);
    checkpoints.push({
      step: "restored",
      stale,
      undone,
      frames: await frames(),
      persisted: restored,
    });
  } catch (error) {
    checkpoints.push({
      step: "failure",
      error: String(error),
      frames: await frames().catch(String),
    });
    throw error;
  } finally {
    await writeFile(join(dir, "work-http-journey.json"), JSON.stringify(checkpoints, null, 2));
    await page.read("globalThis.__workJourney?.close()").catch(() => {});
    await page.close();
  }
});

test("picker keeps the saved default and locks the started chat's lane", pickerJourney);

/**
 * Every link in a Pea message resolves before it draws (field 0.7.36): a delegated child opens
 * through the chat navigator, a Page as a Page Place, an external site away from the app, and a
 * scratch file or malformed target stays copyable text that cannot take the window anywhere.
 */
async function linkJourney() {
  const {
    CONVERSATION_WORK_ARTIFACT_DIR: dir,
    WEB_BASE_URL: base,
    CDP_PORT,
    CDP_TARGET,
  } = process.env;
  if (!dir || !base || !CDP_PORT || !CDP_TARGET)
    throw Error("PRECONDITION: use the owned conversation-work launcher");
  const seed = JSON.parse(await readFile(join(dir, "seed.json"), "utf8"));
  const p = await connectConversation();
  const transcript = "[data-chat-transcript]";
  const message = 'textarea[aria-label="Message"],input[aria-label="Message"]';
  const composerVisible = () =>
    p.read<boolean>(`[...document.querySelectorAll(${JSON.stringify(message)})].some(${visible})`);
  const reveal = async () => {
    await p.until(
      async () =>
        (await composerVisible()) ||
        (await p.has(/^Expand chat$/i)) ||
        (await p.has(/^Expand pea$/i)),
      "the browser finishes loading the Pea controls",
      60_000,
    );
    if (!(await composerVisible()) && (await p.has(/^Expand pea$/i)))
      await p.click(/^Expand pea$/i);
    // A folded Chat keeps its composer laid out off to the side, so unfold by the rail itself.
    const folded = 'button[data-expands="chat"][aria-expanded="false"]';
    if (await p.count(folded)) await p.clickAt(folded);
    await p.until(async () => !(await p.count(folded)), "the Chat pane unfolds");
  };
  const thread = async () => new URL(await p.url()).searchParams.get("thread");
  const here = async () => {
    const at = new URL(await p.url());
    return `${at.pathname}${at.search}${at.hash}`;
  };
  // What the anchor shows now: an in-place chat link follows the window, so read it at the click.
  const hrefOf = (text: string) =>
    p.evaluate(
      ([root, want]) =>
        [...document.querySelectorAll(`${root} a`)]
          .find((a) => a.textContent?.trim() === want)
          ?.getAttribute("href") ?? null,
      [transcript, text] as const,
    );
  // A link opens exactly the address it shows: the click's first history push is the anchor's href,
  // byte for byte. The shell may then rewrite the entry for a tab already open (a reused tab's
  // `place`); the recorder keeps every push and replace, so the order is evidence, not inference.
  type Entry = { kind: "push" | "replace"; url: string };
  const followed: { text: string; shown: string; entries: Entry[]; reached: string }[] = [];
  const entries = () => p.evaluate(() => (window as { __peHistory?: Entry[] }).__peHistory ?? []);
  const follow = async (text: string, what: string) => {
    const shown = (await hrefOf(text))!;
    expect(shown, text).toBeTruthy();
    await p.evaluate(() => ((window as { __peHistory?: Entry[] }).__peHistory = []).length === 0);
    await p.click(new RegExp(`^${text}$`), transcript);
    const pushed = await p.until(
      async () => (await entries()).find((entry) => entry.kind === "push"),
      `${what} pushes an address`,
    );
    // Settled: the window shows the last entry the history recorded.
    await p.until(async () => (await here()) === (await entries()).at(-1)?.url, `${what} settles`);
    const record = { text, shown, entries: await entries(), reached: await here() };
    followed.push(record);
    expect(pushed.url, `${what}: ${JSON.stringify(record)}`).toBe(shown);
  };
  const back = async () => {
    const history = await p.send("Page.getNavigationHistory");
    await p.send("Page.navigateToHistoryEntry", {
      entryId: history.entries[history.currentIndex - 1].id,
    });
  };
  const documents: string[] = [];
  const images: string[] = [];
  const unsubscribe = p.onEvent((event) => {
    if (event.method === "Network.requestWillBeSent" && event.params?.type === "Document")
      documents.push(event.params.request.url);
    if (event.method === "Network.requestWillBeSent" && event.params?.type === "Image")
      images.push(event.params.request.url);
  });
  // The anchors and copyable texts the parent's message drew, as the eye and a click see them.
  const drawn = () =>
    p.evaluate((root) => {
      const box = document.querySelector(root);
      return {
        anchors: [...(box?.querySelectorAll("a") ?? [])].map((a) => ({
          text: a.textContent?.trim(),
          href: a.getAttribute("href"),
          target: a.getAttribute("target"),
          rel: a.getAttribute("rel"),
        })),
        copyable: [...(box?.querySelectorAll('code[role="button"]') ?? [])].map((c) =>
          c.textContent?.trim(),
        ),
        // Text drawn from a link target but offered no copy action.
        plain: [...(box?.querySelectorAll('li code:not([role="button"])') ?? [])].map((c) =>
          c.textContent?.trim(),
        ),
        images: [...(box?.querySelectorAll("img") ?? [])].map((img) => img.getAttribute("src")),
      };
    }, transcript);
  // Inline text can wrap around a line break, so activate it as the Page journey does: focus, Enter.
  const clickCopyable = async (text: string) => {
    await p.until(
      () =>
        p.evaluate(
          ([root, want]) => {
            const found = [
              ...document.querySelectorAll<HTMLElement>(`${root} code[role="button"]`),
            ].find((c) => c.getClientRects().length && c.textContent?.trim() === want);
            found?.focus();
            return found !== undefined && document.activeElement === found;
          },
          [transcript, text] as const,
        ),
      `focus the copyable text "${text}"`,
    );
    await p.press("Enter");
  };
  const file =
    "C:/Users/fixture/AppData/Local/Positive Energy/Pe.Tools/scratch/tool-output/pe_read-fixture.json";
  // Installed before any app script, so the router's history writes go through it.
  await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const record = (kind, original) => function (state, title, url) {
        if (url !== undefined && url !== null) {
          const at = new URL(String(url), location.href);
          (window.__peHistory ??= []).push({ kind, url: at.pathname + at.search + at.hash });
        }
        return original.apply(this, arguments);
      };
      history.pushState = record("push", history.pushState);
      history.replaceState = record("replace", history.replaceState);
    })();`,
  });
  try {
    await p.open(new URL(seed.workUrl, base).href);
    await reveal();
    await p.clickAt(message);
    await p.type("link-kinds");
    await p.click(/^send$/i);
    await p.until(
      async () => (await p.textOf(transcript)).includes("Child audit"),
      "the parent's message draws its links",
      60_000,
    );
    const parent = await thread();
    expect(parent).toBeTruthy();
    const parentUrl = await p.url();
    const links = await drawn();
    await writeFile(join(dir, "links-drawn.json"), JSON.stringify(links, null, 2));
    await p.dump(dir, "links-parent-wide");
    // The field fault, kept as evidence if it returns: a file path drawn as a link is followed.
    if (links.anchors.some((a) => a.text === "pe_read-fixture.json")) {
      await p.click(/^pe_read-fixture\.json$/, transcript);
      await wait(2_000);
      await p.dump(dir, "links-file-anchor-followed");
      throw Error(`A file path drew as a link; following it went to ${await p.url()}`);
    }
    // A chat link opens in place: this address with only its chat swapped.
    const child = new URL(links.anchors.find((a) => a.text === "Child audit")!.href!, base);
    const childRef = child.searchParams.get("thread")!;
    expect(childRef).not.toBe(parent);
    const inPlace = new URL(parentUrl);
    inPlace.searchParams.set("thread", childRef);
    expect(child.pathname).toBe(inPlace.pathname);
    expect([...child.searchParams.keys()].sort()).toEqual(
      [...inPlace.searchParams.keys()].filter((key) => key !== "turn" && key !== "prompt").sort(),
    );
    const external = { target: "_blank", rel: "noopener noreferrer" };
    expect(links.anchors).toContainEqual({
      text: "External reference example.invalid",
      href: "https://example.invalid/reference",
      ...external,
    });
    // A remote image is its link, labelled by its alt text, and never fetched.
    expect(links.anchors).toContainEqual({
      text: "Remote chart example.invalid",
      href: "https://example.invalid/pixel.png",
      ...external,
    });
    expect(links.images).toEqual([]);
    // A tool link carries its path and the chat being read: no draft prompt, document or fragment.
    const tool = links.anchors.find((a) => a.text === "Families");
    expect(tool).toMatchObject({ target: null, rel: null });
    const toolHref = new URL(tool!.href!, base);
    expect(toolHref.pathname).toBe("/families");
    expect(toolHref.searchParams.get("thread")).toBe(parent);
    for (const key of ["prompt", "target"]) expect(toolHref.searchParams.has(key)).toBe(false);
    expect(toolHref.hash).toBe("");
    for (const text of ["pe_read-fixture.json", "Malformed thread", "Elsewhere", "report"])
      expect(links.anchors.map((a) => a.text)).not.toContain(text);
    // A chat link naming another engine environment is text, not this host's same-id chat.
    const elsewhere = `t3-thread://v2/other-env/${childRef}`;
    expect(links.copyable).toEqual([file, "t3-thread://v2/env-only", elsewhere]);
    // A path hiding a right-to-left override shows as written, with no copy action.
    expect(links.plain).toContain("/C:/scratch/report%E2%80%AEnosj.exe");
    await p.send("Browser.grantPermissions", {
      origin: new URL(base).origin,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    });

    for (const width of [1366, 388]) {
      await p.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        mobile: false,
        deviceScaleFactor: 1,
      });
      await p.until(() => p.read<boolean>(`innerWidth === ${width}`), `${width}px viewport`);
      if (width !== 1366) {
        // A narrow window opens on the chat when only one pane fits, as a person reopening it sees.
        await p.open(parentUrl);
        await reveal();
        await p.until(
          async () => (await p.textOf(transcript)).includes("Child audit"),
          "the narrow parent draws its links",
          30_000,
        );
      }
      const origin = await p.evaluate(() => performance.timeOrigin);
      // A file path and a malformed target are text: activating them copies, the window stays.
      const before = await p.url();
      for (const text of [file, "t3-thread://v2/env-only"]) {
        await clickCopyable(text);
        await p.until(
          async () => (await p.evaluate(() => navigator.clipboard.readText())) === text,
          `the clipboard holds "${text}"`,
        );
        expect(await p.url()).toBe(before);
      }
      // A tool link opens the tool on its path alone, keeping the chat; Back returns.
      await follow("Families", "the tool link");
      await back();
      await p.until(async () => (await p.url()) === before, "Back returns from the tool");
      await reveal();
      // The child opens through the chat navigator, in this window, and Back returns to the parent.
      await follow("Child audit", "the chat link");
      expect(await thread()).toBe(childRef);
      await p.until(
        async () => (await p.textOf(transcript)).includes("Say PEA_FIXTURE"),
        "the child's transcript draws",
        30_000,
      );
      await p.dump(dir, `links-child-${width}`);
      await back();
      await p.until(async () => (await thread()) === parent, "Back returns to the parent");
      await p.until(
        async () => (await p.textOf(transcript)).includes("Child audit"),
        "the parent's transcript draws again",
      );
      // A Page link opens its Page Place; Back returns to the parent chat on its route.
      await follow("Readiness Page", "the Page link");
      await p.until(
        () =>
          p.evaluate(() =>
            Boolean(
              document.querySelector('iframe[title="Page chadds-duct-readiness"]')?.getClientRects()
                .length,
            ),
          ),
        "the Page frame is visible",
        30_000,
      );
      expect(new URL(await p.url()).pathname).toBe("/page");
      expect(await thread()).toBe(parent);
      await p.dump(dir, `links-page-${width}`);
      await back();
      await p.until(async () => (await p.url()) === before, "Back returns from the Page");
      await reveal();
      // Chrome reports the requested destination separately from the new tab's current URL.
      // The reserved .invalid host has no page to load.
      const externalUrl = "https://example.invalid/reference";
      const targets = async () =>
        (await p.send("Target.getTargets")).targetInfos as {
          targetId: string;
          openerId?: string;
          type: string;
        }[];
      const { targetInfo: parentTab } = await p.send("Target.getTargetInfo");
      const beforeClick = new Set((await targets()).map((target) => target.targetId));
      let requestedExternal = false;
      const unsubscribeOpen = p.onEvent(({ method, params }) => {
        if (method === "Page.windowOpen" && params.url === externalUrl && params.userGesture)
          requestedExternal = true;
      });
      try {
        await p.click(/^External reference example\.invalid$/, transcript);
        const opened = await p.until(async () => {
          if (!requestedExternal) return;
          return (await targets()).find(
            (target) =>
              target.type === "page" &&
              target.openerId === parentTab.targetId &&
              !beforeClick.has(target.targetId),
          );
        }, "the external link opens a tab of its own");
        await p.send("Target.closeTarget", { targetId: opened.targetId });
      } finally {
        unsubscribeOpen();
      }
      expect(await p.url()).toBe(before);
      // No click above reloaded the app.
      expect(await p.evaluate(() => performance.timeOrigin)).toBe(origin);
    }
    await writeFile(join(dir, "links-followed.json"), JSON.stringify(followed, null, 2));
    expect(documents.filter((url) => new URL(url).pathname.startsWith("/C:"))).toEqual([]);
    expect(images.filter((url) => url.includes("example.invalid"))).toEqual([]);
    await p.send("Emulation.clearDeviceMetricsOverride");
  } catch (error) {
    await p.dump(dir, "links-failure").catch(() => {});
    await writeFile(join(dir, "links-documents.json"), JSON.stringify(documents, null, 2));
    throw error;
  } finally {
    unsubscribe();
    await p.close();
  }
}

test("every link in a Pea message resolves before it draws", linkJourney);

test("Pea admits a local chat turn to its browser tools", async () => {
  const dir = process.env.CONVERSATION_WORK_ARTIFACT_DIR!;
  const base = process.env.WEB_BASE_URL!;
  const seed = JSON.parse(await readFile(join(dir, "seed.json"), "utf8"));
  const chat = await connectConversation();
  const field = 'textarea[aria-label="Message"],input[aria-label="Message"]';
  try {
    await chat.open(new URL(seed.workUrl, base).href);
    await chat.until(
      async () =>
        (await chat.count(field)) > 0 ||
        (await chat.has(/^Expand chat$/i)) ||
        (await chat.has(/^Expand pea$/i)),
      "the composer is available",
      60_000,
    );
    if (!(await chat.count(field)) && (await chat.has(/^Expand pea$/i)))
      await chat.click(/^Expand pea$/i);
    if (!(await chat.count(field)))
      await chat.click(/^Expand chat$/i, undefined, async () => (await chat.count(field)) > 0);
    await chat.clickAt(field);
    await chat.press("a", CTRL);
    await chat.send("Input.insertText", { text: "fixture-browser snapshot" });
    await chat.click(/^send$/i);
    await chat.waitText("Open Pea's browser first", 60_000);
    await chat.dump(dir, "browser-local-admission");
  } finally {
    await chat.close();
  }
});
