import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import {
  decisionBytes,
  decisionKey,
  decisionSubject,
  personKeySchema,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { prove } from "../src/outcome.ts";
import { openPage } from "../src/page.ts";

const PROJECT = "Projects/clinic";
const contents = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const { size, mtimeNs } = statSync(join(folder, name), { bigint: true });
      return { name, size, mtimeNs };
    });

function recordDecision(folder: string) {
  const person = personKeySchema.parse("coworker");
  const subject = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") });
  const bytes = decisionBytes({
    v: 1,
    kind: "value",
    key: decisionKey({ product: "rooms", cell: "note", subject }),
    label: "Fan size",
    value: "E100",
    why: "Quiet enough for the exam rooms.",
    recordedBy: person,
    recordedAt: "2026-01-02T03:04:05.000Z",
    proposedBy: { kind: "person", key: person },
    replaces: [],
  });
  const set = join(folder, "Pe.Tools", ".pe", "decisions", "a".repeat(32));
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, `${createHash("sha256").update(bytes).digest("hex")}.json`), bytes);
}

test(
  "project folder only, no SDK version: Settings shows what the team decided and changes no file",
  prove(
    async (scope) => {
      const host = await startHostInstance({
        seed: ({ firm, shared }) => {
          mkdirSync(firm, { recursive: true });
          recordDecision(join(shared, PROJECT));
        },
      });
      scope.cleanup("the Host stops", host.stop);
      return {
        folder: join(host.paths.shared, PROJECT),
        page: await openPage(`${host.url}/settings?section=host`, scope),
      };
    },
    async ({ folder, page }) => {
      const before = contents(folder);
      expect(before.filter(({ name }) => name.endsWith(".json"))).toHaveLength(1);
      await page.type({ role: "textbox", name: "Project folder" }, PROJECT);
      await page.click({ role: "button", name: "open folder" });
      await expect.poll(page.text).toContain("Quiet enough for the exam rooms.");
      const text = await page.text();
      for (const words of [PROJECT, "Fan size", "E100", "coworker"]) expect(text).toContain(words);
      expect(text).not.toContain("No model has recorded");
      await page.shot("project-folder.png");
      expect(contents(folder)).toEqual(before);
    },
  ),
);
