import { BrowserError } from "@pe/browser";
import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { placesReadingSchema } from "@pe/host-contracts/agent";
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import { openPage } from "../src/page.ts";

async function continueRequest(
  page: Awaited<ReturnType<typeof openPage>>["page"],
  requestId: string,
) {
  try {
    await page.send("Fetch.continueRequest", { requestId });
    return "continued";
  } catch (error) {
    if (
      error instanceof BrowserError &&
      error.method === "Fetch.continueRequest" &&
      error.protocolCode === -32602 &&
      error.message === "Invalid InterceptionId."
    )
      return "dropped";
    throw error;
  }
}

for (const [route, control, field, value] of [
  ["settings", 'details[aria-label="Host"] summary', "section", "host"],
  ["duct-loss", 'fieldset[aria-label="Duct shape"] label:last-child input', "shape", "rect"],
] as const) {
  test(
    `${route} waits for a named Place before accepting the first click`,
    prove(
      async (scope) => {
        const host = await startHostInstance({});
        scope.cleanup("the Host stops", host.stop);
        return { host, ui: await openPage(`${host.url}/${route}`, scope) };
      },
      async ({ host, ui }) => {
        const { page } = ui;
        const place = () => page.evaluate(() => new URLSearchParams(location.search).get("place"));
        const interactive = () =>
          page.evaluate((selector: string) => !!document.querySelector(selector), control);
        await expect.poll(interactive).toBe(true);
        await expect.poll(place).toBeTruthy();
        const id = await place();
        const url = await page.evaluate(() => location.href);
        await page.send("Page.navigate", { url: "about:blank" });
        await expect.poll(() => page.evaluate(() => location.href)).toBe("about:blank");
        let held = "";
        const continuations: Promise<unknown>[] = [];
        const failures: unknown[] = [];
        const unsubscribe = page.subscribe(({ method, params }) => {
          if (method !== "Fetch.requestPaused") return;
          const { requestId, request } = params as {
            requestId: string;
            request: { postData?: string };
          };
          if (request.postData?.includes('"kind":"shell"')) held = requestId;
          else
            continuations.push(
              continueRequest(page, requestId).catch((error: unknown) => failures.push(error)),
            );
        });
        await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/pe/reads/value*" }] });
        try {
          await page.send("Page.navigate", { url });
          await expect.poll(() => held).toBeTruthy();
          await expect
            .poll(
              async () => (await interactive()) || (await ui.text()).includes("Opening saved view"),
            )
            .toBe(true);
          expect(await interactive()).toBe(false);
        } finally {
          unsubscribe();
          await Promise.all(continuations);
          await page.send("Fetch.disable");
          expect(failures).toEqual([]);
        }
        await page.send("Fetch.enable", { patterns: [{ urlPattern: "*/expired-interception" }] });
        try {
          expect(await continueRequest(page, held)).toBe("dropped");
        } finally {
          await page.send("Fetch.disable");
        }
        await ui.click(control);
        await expect
          .poll(async () => {
            const { places } = placesReadingSchema.parse(
              await (await host.fetch("/pe/places")).json(),
            );
            return places.find((p) => p.id === id)?.fields[field];
          })
          .toBe(value);
        const missing = crypto.randomUUID();
        await page.send("Page.navigate", { url: `${host.url}/${route}?place=${missing}` });
        await expect.poll(interactive).toBe(true);
        await expect.poll(place).not.toBe(missing);
      },
    ),
  );
}

test(
  "an open Place keeps an unfinished edit through a failed Places reading and recovery",
  prove(
    async (scope) => {
      const host = await startHostInstance({});
      scope.cleanup("the Host stops", host.stop);
      return { host, ui: await openPage(`${host.url}/settings?section=host`, scope) };
    },
    async ({ host, ui }) => {
      const active = () =>
        ui.page.evaluate(() => !!document.querySelector("[data-desk-place][data-active]"));
      const draft = () =>
        ui.page.evaluate(
          () =>
            document.querySelector<HTMLInputElement>('input[aria-label="Project folder"]')?.value ??
            null,
        );
      await expect.poll(active).toBe(true);
      await ui.type({ role: "textbox", name: "Project folder" }, "Projects/draft");
      expect(await draft()).toBe("Projects/draft");
      const { state } = host.paths;
      const files = readdirSync(state, { recursive: true, encoding: "utf8" }).filter(
        (file) => basename(file) === "pe.db",
      );
      expect(files).toHaveLength(1);
      using db = new DatabaseSync(join(state, files[0]!), { timeout: 5000 });
      db.exec("ALTER TABLE place RENAME TO unavailable_place");
      try {
        expect((await host.fetch("/pe/places")).status).toBe(503);
        await expect.poll(active).toBe(false);
        expect.soft(await draft()).toBe("Projects/draft");
      } finally {
        db.exec("ALTER TABLE unavailable_place RENAME TO place");
      }
      expect((await host.fetch("/pe/places")).status).toBe(200);
      await expect.poll(active).toBe(true);
      expect(await draft()).toBe("Projects/draft");
    },
  ),
);
