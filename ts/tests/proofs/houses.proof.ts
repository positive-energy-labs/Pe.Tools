import { createPeClient } from "@pe/product-catalog/catalog";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { checkout } from "./src/prepare.ts";
import { withRevit } from "./src/with-revit.ts";

const str = z.string();
const plain = str.regex(/^[A-Za-z0-9_-]+$/);
const planSchema = z.object({
  standIn: str,
  folder: str,
  houses: z.record(
    plain,
    z.object({
      source: str,
      links: z.record(str, str).optional(),
      linkless: z.boolean().optional(),
      rooms: z.record(str, z.record(str, z.array(z.tuple([z.number(), z.number()])))).optional(),
      reads: z.record(plain, z.array(str)),
    }),
  ),
});
const gitCommon = () =>
  execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim();
const fixtures =
  process.env.PE_PRIVATE_FIXTURES ?? join(dirname(gitCommon()), ".private", "fixtures");
const planFile = join(fixtures, "houses.json");
if (!existsSync(planFile))
  throw Error(`No houses list at ${planFile}; create it or set PE_PRIVATE_FIXTURES.`);
const plan = planSchema.parse(JSON.parse(readFileSync(planFile, "utf8")));
const cs = (name: string) => readFileSync(join(checkout, "tools/load-geometry", name), "utf8");
const samePath = (a?: string | null, b?: string | null) =>
  Boolean(a && b && resolve(a).toLowerCase() === resolve(b).toLowerCase());
for (const [alias, house] of Object.entries(plan.houses)) {
  test(
    alias,
    { timeout: 3_600_000 },
    withRevit({ year: 2026, model: plan.standIn }, async (p) => {
      await mkdir(plan.folder, { recursive: true });
      const before = new Set(
        (await p.revit.client.listDocs(p.signal)).documents.map((d) => d.fence.openIncarnationId),
      );
      const links: Record<string, string> = {};
      const newDocs = async (signal?: AbortSignal) =>
        (await p.revit.client.listDocs(signal)).documents.filter(
          (d) =>
            !before.has(d.fence.openIncarnationId) &&
            !Object.values(links).some((link) => samePath(d.key.modelPath, link)),
        );
      try {
        const quiet = async (source: string, name: string) => {
          const copy = join(p.folder, name);
          await copyFile(source, copy);
          await chmod(copy, 0o666);
          const found = await p.script<{ workshared: boolean; references: unknown[] }>(
            cs("quiet-copy.cs"),
            { input: { copy, links: {} } },
          );
          expect(
            found.workshared || found.references.length > 0 || house.linkless,
            name,
          ).toBeTruthy();
          return copy;
        };
        for (const [i, [part, source]] of Object.entries(house.links ?? {}).entries())
          links[part] = await quiet(source, `${alias}-link${i}.rvt`);
        const model = await quiet(house.source, `${alias}.rvt`);
        const opened = await p.script<{ placed: { document: string | null; off: number }[] }>(
          cs("open-copy.cs"),
          { input: { copy: model, links } },
        );
        expect(
          opened.placed.length >= Object.keys(links).length &&
            opened.placed.every((r) => r.document && r.off < 1e-6),
          JSON.stringify(opened),
        ).toBe(true);
        const [doc, ...extra] = await newDocs(p.signal);
        if (!doc || extra.length)
          throw Error(`Expected 1 opened house in Revit, found ${doc ? extra.length + 1 : 0}.`);
        if (house.rooms)
          await p.script(cs("draw-rooms.cs"), { input: { copy: model, rooms: house.rooms } });
        const pe = createPeClient(p.host.url, p.host.fetch);
        const headers = { "x-pe-document-key": encodeURIComponent(doc.key.id) };
        for (const [name, views] of Object.entries(house.reads)) {
          const seconds: number[] = [];
          let answer: unknown;
          for (let i = 0; i < 2; i++) {
            const started = performance.now();
            answer = await pe.call(
              "operation.call",
              { body: { key: "rooms.envelope", request: { views } } },
              { headers },
            );
            seconds.push(Math.round((performance.now() - started) / 100) / 10);
          }
          await writeFile(
            join(plan.folder, `${name}.envelope.json`),
            JSON.stringify({ seconds, opened, answer }, null, 1),
          );
        }
      } finally {
        for (const open of await newDocs())
          await p.revit.client.closeDocument({
            documentKeyId: open.key.id,
            expectedFence: open.fence,
            saveChanges: false,
          });
      }
    }),
  );
}
