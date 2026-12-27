import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { reveal } from "@pe/host-contracts/credential-read";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { sha256Hex } from "@pe/host-core";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { elementSubject } from "../../../products/ducts/domain/src/work-subject.ts";
import { webClient } from "../../../scripts/web-paths.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, jsonReply, rawHttp } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const shots = join(import.meta.dirname, "../../../../.artifacts/duct-rulings");
const SET = "a".repeat(32);
const FOLDER = "Projects/clinic";
const END = "open-end:fixture-6:1";
const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  issues: [
    {
      id: END,
      kind: "open-end" as const,
      elementId: 6,
      connector: 1,
      note: "end 1 is open",
      groupId: "g1",
    },
  ],
};

const bounds = { minX: 1, minY: -1, minZ: -1, maxX: 7, maxY: 7, maxZ: 5 };
const element = (min: number[], max: number[], categoryId: number, handle: object) => ({
  handle: { documentKey: DOC_KEY, kind: "Solid", heightRole: "none", ...handle },
  firstVertex: 0,
  vertexCount: 0,
  bounds: {
    minX: min[0],
    minY: min[1],
    minZ: min[2],
    maxX: max[0],
    maxY: max[1],
    maxZ: max[2],
  },
  focus: !("linkInstanceId" in handle),
  categoryId,
  representation: "oriented-box",
  orientedBox: {
    center: min.map((low, i) => (low + max[i]!) / 2),
    axisX: [1, 0, 0],
    axisY: [0, 1, 0],
    axisZ: [0, 0, 1],
    halfSize: min.map((low, i) => (max[i]! - low) / 2),
    frame: "bounds",
  },
});
const completeness = {
  complete: true,
  deferredCandidates: 0,
  acquisitionLimitedElements: 0,
  limitReason: null,
  approximateElements: 1,
  class: "approximate",
};
const scene = (() => {
  const json = new TextEncoder().encode(
    JSON.stringify({
      format: "space-scene-v6",
      requestedContextPaddingFt: 10,
      effectiveContextPaddingFt: 10,
      evidence: {
        documentKey: DOC_KEY,
        revision: 1,
        observedAt: "2026-12-24T12:00:00Z",
        frame: "host-internal-ft",
      },
      bounds,
      triangles: 0,
      elements: [
        element([1, -1, -1], [2, 0, 0], -2008000, {
          elementId: 1,
          uniqueId: "fixture-1",
          category: "Ducts",
        }),
        element([1, 1, -1], [7, 7, 5], -2001320, {
          elementId: 501,
          uniqueId: "beam-501",
          category: "Structural Framing",
          linkInstanceId: 77,
          linkInstanceUniqueId: "structure-link-77",
        }),
      ],
      sources: [],
      requestedElementIds: [],
      omittedElements: 0,
      unavailableElements: [],
      detachedElementIds: [],
      completeness,
      levels: { sources: [], planes: [] },
      phase: "New Construction",
    }),
  );
  const bytes = Buffer.alloc(Math.ceil((8 + json.byteLength) / 4) * 4, 32);
  bytes.set([0x50, 0x53, 0x43, 0x31]);
  bytes.writeUInt32LE(json.byteLength, 4);
  bytes.set(json, 8);
  return bytes;
})();
const sceneId = sha256Hex(scene);
const work = {
  broadCandidates: 1,
  extractedElements: 1,
  extractedTriangles: 0,
  nativeMilliseconds: 1,
  peakRetainedTriangles: 0,
  nativeGeometryCalls: 0,
  acquiredTriangles: 0,
  contextGeometryCalls: 0,
  longestApiHoldMilliseconds: 1,
  cumulativeApiHoldMilliseconds: 1,
  sliceCount: 1,
  basisValidations: 0,
  ledgerTouches: 0,
  sessionHits: 0,
};
const artifact = {
  id: sceneId,
  url: `/pe/space/scenes/${sceneId}/artifact`,
  bytes: scene.byteLength,
};
const sceneAnswer = nativeResponseSchema("revit.detail.space-scene").parse({
  ...artifact,
  stagedChunkBytes: 0,
  scene: {
    format: "space-scene-v6",
    frame: "host-internal-ft",
    hostDocumentKey: DOC_KEY,
    observedAt: "2026-12-24T12:00:00Z",
    bounds,
    triangles: 0,
    elements: 2,
    focusElements: 1,
    contextElements: 1,
    requestedElements: 0,
    omittedElements: 0,
    unavailableElements: 0,
    sources: 1,
    unreadSources: 0,
    detachedElements: 0,
    phase: "New Construction",
    work,
    completeness,
    levels: {
      levels: 0,
      planes: 0,
      coincidentGroups: 0,
      unavailableSources: 0,
      work: { nativeMilliseconds: 0, startPrivateBytes: 0, endPrivateBytes: 0 },
    },
  },
  evidence: {
    documentKey: DOC_KEY,
    revision: 1,
    observedAt: "2026-12-24T12:00:00Z",
    frame: "host-internal-ft",
    summary: {
      acquisitionRequested: true,
      detail: "outline",
      sources: { loaded: 1, unloaded: 0, unavailable: 0 },
      acquisition: {
        acquired: 0,
        empty: 0,
        partial: 0,
        failed: 0,
        deferred: 0,
        approximate: 1,
        outsideScope: 0,
      },
      coverage: {
        sourceUnread: 0,
        partialGeometry: 0,
        failedGeometry: 0,
        deferred: 0,
        approximate: 1,
        nested: 0,
      },
    },
    artifact,
  },
});

test("Chromium: a disagreement shows both people and closes on either, an unreachable folder never reads as nothing decided, a folder opens and is forgotten, and a linked element takes a decision", async () => {
  mkdirSync(shots, { recursive: true });
  let captures = 0;
  const host = await bootHost({
    webRoot: webClient,
    asksProjectHome: true,
    setupHomes: ({ isolatedRoot }) => {
      mkdirSync(join(isolatedRoot, "shared-drive", FOLDER), { recursive: true });
    },
    onRequest: (req, res) => {
      if (!req.url?.includes("/pe/space/scenes/")) return false;
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(scene);
      return true;
    },
    exchange: (_session, sent) => {
      const { requestId = randomUUID(), key, target } = JSON.parse(sent.body || "{}");
      if (key === "revit.detail.space-scene") captures++;
      const answers: Record<string, unknown> = {
        "host.ops.catalog": { hostContractVersion: HOST_CONTRACT_VERSION, keys: [] },
        "project.home.get": {
          ...revitAnswers.bound,
          path: FOLDER,
          set: SET,
        },
        "ducts.snapshot.roster": network,
        "ducts.snapshot.walk": network,
        "ducts.tables": { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
        "revit.detail.space-scene": sceneAnswer,
      };
      if (!(key in answers))
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      return jsonReply({ requestId, key, verdict: "ok", ranOn: target, result: answers[key] });
    },
  });
  const context = mintContext({ kind: "human", via: "local" });
  const drive = join(host.isolatedRoot, "shared-drive");
  const files = join(drive, FOLDER, "Pe.Tools", ".pe", "decisions", SET);
  const state = lastPersonState({
    ...resolveDesktopHostConfig(),
    stateTree: () => stateTree(host.stateDir),
  });
  const record = async (person: string, decision: object, folder = FOLDER) => {
    sawPerson(state, person);
    const id = randomUUID();
    const sent = await rawHttp(`${host.baseUrl}/actions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(context),
      },
      body: JSON.stringify({
        id,
        key: "decisions.record",
        target: { kind: "host" },
        input: {
          folder,
          set: SET,
          saw: [],
          decision: {
            ...decision,
          },
        },
      }),
    });
    expect(sent.status, sent.text).toBe(202);
    const receipt = await settle(host.journal.wait(id));
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ state: "succeeded" });
  };
  await expect
    .poll(async () => (await settle(host.fleet.roster)).documents[0]?.projectHome)
    .toBe(FOLDER);
  const role = (value: string, why: string) => ({
    kind: "value",
    key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-100" })),
    label: "role at FC-1",
    value,
    why,
  });
  await record("ana@firm", {
    kind: "value",
    key: rulingDecision("assumptions", END),
    label: "open end at SD-6",
    value: "ignore",
    why: "Capped in the field.",
  });
  await record("ana@firm", role("passive", "Transfer fan."));
  const late = join(files, "..", "late");
  renameSync(files, late);
  await record("ben@firm", role("fan", "It moves design air."));
  for (const name of readdirSync(late)) renameSync(join(late, name), join(files, name));
  writeFileSync(join(files, `${"f".repeat(64)}.json`), "{");
  sawPerson(state, "ana@firm");

  const browser = await openBrowser({
    mode: "headless",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  let failed: (() => Promise<void>) | undefined;
  try {
    const page = await browser.page();
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 2200,
      height: 1100,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const input = gestures(page);
    const shoot = (name: string) => input.shot(join(shots, `${name}.png`));
    failed = async () => {
      await shoot("failed");
      console.error((await text()).slice(0, 3000));
    };
    const go = (path: string) => page.send("Page.navigate", { url: `${host.baseUrl}${path}` });
    const press = (name: string | RegExp, within?: string) =>
      expect
        .poll(() => input.click({ role: "button", name, ...(within && { within }) }), {
          timeout: 8_000,
        })
        .toMatchObject({ outcome: "done" });
    const type = (name: string | RegExp, words: string) =>
      expect
        .poll(() => input.type({ role: "textbox", name }, words), { timeout: 8_000 })
        .toMatchObject({ outcome: "done" });
    const says = (words: string) => expect.poll(text, { timeout: 8_000 }).toContain(words);
    const ducts = routeAddress("duct-systems").link(
      { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: "SA" })] } },
      { target: DOC_KEY },
    );

    await go(ducts);
    await says("people disagree, newest is used");
    await says("ana@firm");
    await says("Capped in the field.");
    await says("ben@firm");
    await says("It moves design air.");
    await says("1 file cannot be read yet");
    await shoot("1-contested");
    await press("Keep passive");
    await expect.poll(text, { timeout: 8_000 }).not.toContain("people disagree");
    await press("Withdraw", "[data-decision='role at FC-1 · #100']");
    await says("withdrawn ana@firm");
    await shoot("2-closed-then-withdrawn");

    renameSync(join(drive, "Projects"), join(drive, "Away"));
    await host.emitDocumentChanged(2);
    await go(ducts);
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              document.querySelector<HTMLElement>("[data-decisions-problem=unreachable]")
                ?.innerText ?? "",
          ),
        { timeout: 8_000 },
      )
      .toContain("clinic");
    expect(await text()).not.toContain("Nothing recorded here yet");
    await shoot("3-unreachable");
    renameSync(join(drive, "Away"), join(drive, "Projects"));

    const { identifier } = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch; window.fetch = async (...args) => {
        const sent = await new Request(...args).clone().text();
        if (sent.includes('"decisions.folders"') && window.loading === undefined) {
          window.loading = true;
          await new Promise((resolve) => setTimeout(resolve, 3000));
          window.loading = false;
        }
        return send(...args);
      };`,
    })) as { identifier: string };
    const loading = () => page.evaluate(() => Reflect.get(window, "loading") === true);
    await go("/settings?section=host");
    await expect.poll(loading, { timeout: 8_000 }).toBe(true);
    await type("Project folder", FOLDER);
    await press("open folder");
    expect(await loading()).toBe(true);
    await says("ana@firm");
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await page.evaluate(() => {
      const prev = window.fetch;
      let foldersCalls = 0;
      let failReads = false;
      Reflect.set(window, "__foldersCalls", () => foldersCalls);
      Reflect.set(window, "__setFailReads", (next: boolean) => (failReads = next));
      window.fetch = async (...args) => {
        const body = await new Request(...args).clone().text();
        if (body.includes('"decisions.folders"')) foldersCalls += 1;
        if (failReads && body.includes('"decisions.read"')) {
          return new Response(JSON.stringify({ error: "Temporary read outage" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return prev(...args);
      };
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(
      await page.evaluate(() => (Reflect.get(window, "__foldersCalls") as () => number)()),
    ).toBe(0);
    await record("ana@firm", {
      ...role("passive", "Seen without a reload."),
      key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-live" })),
      label: "role at FC-9",
    });
    await says("Seen without a reload.");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const foldersAfterLive = await page.evaluate(() =>
      (Reflect.get(window, "__foldersCalls") as () => number)(),
    );
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(
      await page.evaluate(() => (Reflect.get(window, "__foldersCalls") as () => number)()),
    ).toBe(foldersAfterLive);
    await page.evaluate(() => {
      Reflect.set(window, "__keptDecision", document.querySelector("[data-decision]"));
      (Reflect.get(window, "__setFailReads") as (next: boolean) => void)(true);
      return true;
    });
    await record("ana@firm", {
      ...role("passive", "Triggers failed refresh."),
      key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-live-2" })),
      label: "role at FC-10",
    });
    await says("Temporary read outage");
    expect(await text()).toContain("Seen without a reload.");
    expect(
      await page.evaluate(
        () => document.querySelector("[data-decision]") === Reflect.get(window, "__keptDecision"),
      ),
    ).toBe(true);
    await page.evaluate(() => {
      (Reflect.get(window, "__setFailReads") as (next: boolean) => void)(false);
      return true;
    });
    await record("ana@firm", {
      ...role("passive", "Clears refresh error."),
      key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-live-3" })),
      label: "role at FC-11",
    });
    await says("Clears refresh error.");
    await expect.poll(text, { timeout: 8_000 }).not.toContain("Temporary read outage");
    mkdirSync(join(drive, "Other", "Pe.Tools"), { recursive: true });
    renameSync(join(drive, "Projects"), join(drive, "Away"));
    await record(
      "ana@firm",
      {
        ...role("passive", "Trigger folder check."),
        key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-other-1" })),
        label: "role at FC-12",
      },
      "Other",
    );
    await says("This folder cannot be reached now, so this may be out of date.");
    expect(await text()).toContain("Seen without a reload.");
    expect(
      await page.evaluate(
        () => document.querySelector("[data-decision]") === Reflect.get(window, "__keptDecision"),
      ),
    ).toBe(true);
    renameSync(join(drive, "Away"), join(drive, "Projects"));
    await record(
      "ana@firm",
      {
        ...role("passive", "Recover folder check."),
        key: rulingDecision("roles", elementSubject({ uniqueId: "fixture-other-2" })),
        label: "role at FC-13",
      },
      "Other",
    );
    await expect.poll(text, { timeout: 8_000 }).not.toContain("may be out of date");
    await shoot("4-folder-revit-closed");
    renameSync(join(drive, "Projects"), join(drive, "Away"));
    await go("/settings?section=host");
    await says("cannot be reached now");
    await shoot("5-folder-offline");
    renameSync(join(drive, "Away"), join(drive, "Projects"));
    await press("forget");
    await expect.poll(text, { timeout: 8_000 }).not.toContain("cannot be reached now");

    await go(`${ducts}&context=glass`);
    await expect
      .poll(() => input.locate("[data-model-picture] canvas"), { timeout: 8_000 })
      .toBeTruthy();
    let tries = 0;
    await expect
      .poll(
        async () => {
          const canvas = (await input.locate("[data-model-picture] canvas"))!;
          const at = {
            x: canvas.x + canvas.width * 0.5,
            y: canvas.y + canvas.height * (0.25 + 0.05 * (tries++ % 10)),
            button: "left" as const,
            clickCount: 1,
          };
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
          return text();
        },
        { timeout: 10_000, interval: 600 },
      )
      .toContain("Structural Framing in a link");
    const drawn = captures;
    await type(/^Decision about Structural/, "Keep clear of this");
    await press("Record Keep clear of this");
    await says("Keep clear of this ana@firm");
    for (let i = 0; i < 12; i++) {
      expect(await text()).toContain("Keep clear of this ana@firm");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(captures).toBe(drawn);
    await shoot("6-linked-element");
  } catch (error) {
    await failed?.();
    throw error;
  } finally {
    await browser.close();
    retireContext(context);
    await host.close();
  }
}, 120_000);
