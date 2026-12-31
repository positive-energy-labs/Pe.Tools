import { gestures, openBrowser } from "@pe/browser";
import {
  canonicalTargetKey,
  cellPatches,
  familyCellKey,
  parameterValuesWork,
  routeAddress,
  subjectCode,
  type PodMember,
} from "@pe/host-contracts/agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { DOC_KEY } from "./action-host.ts";
import { familiesHost, TYPE } from "./families-model.ts";
import { holdRequests } from "./held-requests.ts";

const REVIEW = "Review family parameter changes";
const PARAM_REVIEW = "1 write";
const WAIT = { timeout: 8_000 };

const out =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/families-apply");

export async function familiesWorld(
  options: { readonly includeFan?: boolean; readonly projectBound?: readonly string[] } = {},
) {
  const model = await familiesHost({
    webRoot: webClient,
    includeFan: options.includeFan,
    projectBound: options.projectBound,
  });
  return {
    ...model,
    editsInOneStep: (edits: readonly (readonly [string, string, string])[]) =>
      model.host.stage(
        "families",
        edits.flatMap(([familyName, parameter, value]) =>
          cellPatches(
            ["cells"],
            familyCellKey({ familyName, typeName: TYPE, parameter }),
            {},
            {
              kind: "set",
              rung: { value: { value, storageType: "String" } },
              baseline: {
                value: { value: model.held[familyName]![parameter], storageType: "String" },
              },
            },
          ),
        ),
      ),
  };
}
type World = Awaited<ReturnType<typeof familiesWorld>>;

export const stagedParamsIn = (doc: any) =>
  Object.entries<any>(doc.targets ?? {}).flatMap(([key, entry]) =>
    entry.edit ? [[key, entry.edit.value]] : [],
  );

export async function familiesPage(world: World, name: string) {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
  mkdirSync(out, { recursive: true });
  const browser = await openBrowser({ mode: "headless" });
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const seen: Record<string, unknown> = {};
  onTestFinished(async () => {
    await input.shot(join(out, `${name}-end.png`));
    const { held, applied } = world;
    const evidence = { seen, sent: applied, held, page: await text() };
    writeFileSync(join(out, `${name}.json`), JSON.stringify(evidence, null, 2));
    await browser.close();
  });
  const press = (label: string | RegExp) =>
    expect
      .poll(() => input.click({ role: "button", name: label }), WAIT)
      .toMatchObject({ outcome: "done" });
  const cell = (family: string, parameter: string) =>
    `[data-subject="name:${parameter}"] [role="gridcell"][aria-colindex="${Object.keys(world.held).indexOf(family) + 2}"]`;
  const readCell = (family: string, parameter: string) =>
    page.evaluate(
      (at) => {
        const el = document.querySelector<HTMLElement>(at);
        if (!el) return null;
        return {
          old: el.querySelector<HTMLElement>(".pe-grid-cell-old")?.textContent?.trim() ?? null,
          arrow: el.querySelector<HTMLElement>(".pe-grid-cell-arrow")?.textContent?.trim() ?? null,
          value: el.querySelector<HTMLElement>(".pe-grid-cell-value")?.textContent?.trim() ?? null,
          stagedBy: el.getAttribute("data-staged"),
          proposal: el.hasAttribute("data-proposal"),
        };
      },
      cell(family, parameter),
    );
  const shows = (family: string, parameter: string, value: string) =>
    expect.poll(() => readCell(family, parameter), WAIT).toMatchObject({ old: null, value });
  const showsChange = (
    family: string,
    parameter: string,
    prior: string,
    next: string,
    options: { readonly stagedBy?: string | null; readonly proposal?: boolean } = {},
  ) =>
    expect
      .poll(() => readCell(family, parameter), WAIT)
      .toMatchObject({
        old: prior,
        arrow: "→",
        value: next,
        ...(options.stagedBy !== undefined ? { stagedBy: options.stagedBy } : {}),
        ...(options.proposal !== undefined ? { proposal: options.proposal } : {}),
      });
  const current = async () => {
    const { revision } = await world.host.work("families");
    const { revision: paramRev } = await world.paramWork();
    await expect
      .poll(
        () => page.evaluate(() => document.querySelector("[data-revision]")?.textContent ?? null),
        WAIT,
      )
      .toBe(`r${revision} · r${paramRev}`);
  };
  const waiting = () => page.evaluate(() => document.querySelectorAll("[data-review-item]").length);
  await page.send("Page.navigate", {
    url: world.host.baseUrl + routeAddress("families").link({}, { target: DOC_KEY }),
  });

  const errorsShown = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-outcome=error], [data-outcome=refused]")]
        .map(({ innerText }) => innerText.trim())
        .filter(Boolean),
    );
  const settled = () =>
    expect
      .poll(() => page.evaluate(() => document.querySelectorAll("[aria-busy=true]").length), WAIT)
      .toBe(0);
  const undoButton = () =>
    page.evaluate(() => {
      const button = [...document.querySelectorAll("button")].find((each) =>
        each.getAttribute("aria-label")?.startsWith("Undo"),
      );
      const hint = button?.getAttribute("interestfor");
      return {
        label: button?.getAttribute("aria-label") ?? null,
        disabled: button?.getAttribute("aria-disabled") === "true",
        hint: (hint && document.getElementById(hint)?.textContent?.trim()) || null,
      };
    });

  const review = async (step: string, buttonLabel = "Apply families", sentence = REVIEW) => {
    const open = () =>
      page.evaluate(
        (expected) =>
          [...document.querySelectorAll<HTMLElement>(":popover-open")]
            .map(({ innerText }) => innerText)
            .find((words) => words.includes(expected)) ?? "",
        sentence,
      );
    await press(buttonLabel);
    await expect.poll(open, WAIT).toContain(sentence);
    const lines = (await open()).split("\n").map((line) => line.trim());
    const shown = lines.filter((line) => line && line !== "cancel" && line !== "apply");
    seen[`${step}: confirmation`] = shown;
    await input.shot(join(out, `${name}-${step}.png`));
    return shown;
  };

  return {
    seen,
    undoButton,
    text,
    current,
    shows,
    showsChange,
    press,
    async typeParameter(family: string, parameter: string, value: string) {
      const target = cell(family, parameter);
      await expect.poll(() => input.click(target), WAIT).toMatchObject({ outcome: "done" });
      await input.press(value[0]!);
      if (value.length > 1)
        await expect
          .poll(() => input.type(`${target} input`, value.slice(1)), WAIT)
          .toMatchObject({ outcome: "done" });
      await input.press("Enter");
      const key = canonicalTargetKey({
        ownerKind: "element-type",
        stableTargetId: world.typeUidOf(family),
        parameterId: world.paramIdOf(parameter),
        scope: "type",
      });
      await expect
        .poll(async () => (await world.paramWork()).doc.targets[key]?.edit, WAIT)
        .toBeTruthy();
      await current();
      return key;
    },
    async writeParameters(step: string) {
      const before = world.parameterWrites.length;
      const shown = await review(step, "Write to Revit", PARAM_REVIEW);
      await press("apply");
      await expect.poll(() => world.parameterWrites.length, WAIT).toBeGreaterThan(before);
      await settled();
      await current();
      const errors = await errorsShown();
      seen[`${step}: param errors`] = errors;
      return { shown, errors, sent: world.parameterWrites.slice(before) };
    },
    async putBackFirst(labelMatch: RegExp) {
      await press("Put back");
      await press(labelMatch);
      await press("Confirm put-back");
      await settled();
    },
    paramWorkKey: () => parameterValuesWork(DOC_KEY),
    async accept(what: string) {
      await current();
      const offered = await waiting();
      seen[`Accept ${what}`] = offered ? "offered" : "the page offers nothing to accept";
      if (!offered) return;
      await press(/^Accept /);
      await expect.poll(waiting, WAIT).toBe(offered - 1);
      await current();
    },
    async read() {
      await current();
      await press("Read families");
      for (const [family, values] of Object.entries(world.held))
        await shows(family, "Manufacturer", values.Manufacturer!);
      await expect.poll(async () => (await world.doc()).takenAt, WAIT).toEqual(expect.any(String));
      await current();
    },
    async stagesWithoutTyping(family: string, parameter: string, value: string) {
      await world.editsInOneStep([[family, parameter, value]]);
      await current();
      await shows(family, parameter, value);
    },
    async opensPodFile({ pod, path }: PodMember) {
      const ids = [subjectCode({ keyKind: "name", key: [pod, path] })];
      const at = routeAddress("pods").link({ member: { kind: "ids", ids } });
      await page.send("Page.navigate", { url: world.host.baseUrl + at });
    },
    async type(family: string, parameter: string, value: string) {
      const target = cell(family, parameter);
      await expect.poll(() => input.click(target), WAIT).toMatchObject({ outcome: "done" });
      await input.press(value[0]!);
      if (value.length > 1)
        await expect
          .poll(() => input.type(`${target} input`, value.slice(1)), WAIT)
          .toMatchObject({ outcome: "done" });
      await input.press("Enter");
      const key = familyCellKey({ familyName: family, typeName: TYPE, parameter });
      await expect
        .poll(async () => (await world.doc()).cells[key]?.edit?.value.value, WAIT)
        .toBe(value);
      await current();
    },
    async pressesDelete(family: string, parameter: string, key = "Delete") {
      await expect
        .poll(() => input.click(cell(family, parameter)), WAIT)
        .toMatchObject({ outcome: "done" });
      await input.press(key);
      await settled();
      seen[`${parameter} after ${key}`] = await text();
      await input.shot(join(out, `${name}-${parameter}-deleted.png`));
    },
    async pressesUndo(family?: string, parameter?: string) {
      if (family && parameter)
        await expect
          .poll(() => input.click(cell(family, parameter)), WAIT)
          .toMatchObject({ outcome: "done" });
      await input.press("Control+Z");
    },
    async leavesTheRefusedCell(reason: string) {
      expect(await text()).toContain(reason);
      await input.press("Escape");
      const editors = () =>
        page.evaluate(() => document.querySelectorAll('[role="gridcell"] input').length);
      await expect.poll(editors, WAIT).toBe(0);
    },
    async typesBeforeWorkIsRead(family: string, parameter: string, value: string) {
      const work = await holdRequests(page, "*/pe/route-state/parameter-values*");
      await page.send("Page.reload");
      await work.asked();
      const target = cell(family, parameter);
      await expect.poll(() => input.click(target), WAIT).toMatchObject({ outcome: "done" });
      const hint = await page.evaluate(
        (at) => document.querySelector<HTMLElement>(at)?.getAttribute("data-hint") ?? null,
        target,
      );
      for (const key of [...value, "Enter"]) await input.press(key);
      const before = await errorsShown();
      seen["typed, Work not read"] = await text();
      await input.shot(join(out, `${name}-held.png`));
      await work.stop();
      await current();
      await settled();
      const after = await errorsShown();
      seen["typed, Work read since"] = await text();
      return { before, after, hint };
    },
    async undo() {
      seen["Undo before"] = await undoButton();
      const pressed = await input.click({ role: "button", name: /^Undo/ });
      seen["Undo pressed"] =
        pressed.outcome === "blocked" ? `blocked: ${pressed.reason}` : pressed.outcome;
      await settled();
      await current();
      seen["Undo after"] = { button: await undoButton(), page: await text() };
    },
    async reload() {
      await page.send("Page.reload");
      await current();
    },
    async reviews(step: string) {
      const shown = await review(step);
      await press("cancel");
      return shown;
    },
    async reviewParameters(step: string) {
      const shown = await review(step, "Write to Revit", PARAM_REVIEW);
      await press("cancel");
      return shown;
    },
    async apply(step: string) {
      const before = world.applied.length;
      const shown = await review(step);
      await press("apply");
      await expect.poll(() => world.applied.length, WAIT).toBeGreaterThan(before);
      await settled();
      const errors = await errorsShown();
      seen[`${step}: errors on the page`] = errors;
      seen[`${step}: page after`] = await text();
      return { shown, errors, sent: world.applied.slice(before) };
    },
    async applyRefused() {
      const before = await errorsShown();
      await press("Apply families");
      await expect.poll(errorsShown, WAIT).not.toEqual(before);
      const errors = await errorsShown();
      seen["Apply refused"] = errors;
      return { errors: errors.join("\n"), sent: world.applied };
    },
  };
}
