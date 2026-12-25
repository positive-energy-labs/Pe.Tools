import { gestures, openBrowser } from "@pe/browser";
import {
  cellPatches,
  familyCellKey,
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

const REVIEW = "Review family parameter changes";
const WAIT = { timeout: 8_000 };

const out =
  process.env.PE_SHOTS ?? join(import.meta.dirname, "../../../../.artifacts/families-apply");

export async function familiesWorld() {
  const model = await familiesHost({ webRoot: webClient });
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

export const stagedIn = (doc: any) =>
  Object.values<any>(doc.cells).flatMap(({ edit }) => (edit ? [edit.value.value] : []));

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
  const shows = (family: string, parameter: string, value: string) =>
    expect
      .poll(
        () =>
          page.evaluate(
            (at) => document.querySelector<HTMLElement>(at)?.innerText.trim() ?? null,
            cell(family, parameter),
          ),
        WAIT,
      )
      .toBe(value);
  const current = async () => {
    const { revision } = await world.host.work("families");
    await expect
      .poll(
        () => page.evaluate(() => document.querySelector("[data-revision]")?.textContent ?? null),
        WAIT,
      )
      .toBe(`r${revision}`);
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

  return {
    seen,
    text,
    current,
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
    async apply(step: string) {
      const before = world.applied.length;
      const open = () =>
        page.evaluate(
          (sentence) =>
            [...document.querySelectorAll<HTMLElement>(":popover-open")]
              .map(({ innerText }) => innerText)
              .find((words) => words.includes(sentence)) ?? "",
          REVIEW,
        );
      await press("Apply families");
      await expect.poll(open, WAIT).toContain(REVIEW);
      const lines = (await open()).split("\n").map((line) => line.trim());
      const shown = lines.filter((line) => line && line !== "cancel" && line !== "apply");
      seen[`${step}: confirmation`] = shown;
      await input.shot(join(out, `${name}-${step}.png`));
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
