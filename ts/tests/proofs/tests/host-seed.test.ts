import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { decisionKey, decisionSubject, uniqueIdSchema } from "@pe/host-contracts/agent";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { proofHost } from "../src/host.ts";

const host = new URL("../../../apps/host/", import.meta.url);
const seedPerson = `
  const { resolveDesktopHostConfig } = await import("./src/desktop-config.ts");
  const { lastPersonState, sawPerson } = await import("./src/last-person.ts");
  sawPerson(lastPersonState(resolveDesktopHostConfig()), "coworker");`;

test("a Host starts on seeded files, and a second Host on the same root keeps its state", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-seeded-"));
  const signal = AbortSignal.timeout(200_000);
  const first = await startHostInstance({
    web: false,
    root,
    seed: ({ firm, shared }, env) => {
      mkdirSync(firm, { recursive: true });
      mkdirSync(join(shared, "Projects/a"), { recursive: true });
      execFileSync(process.execPath, ["--input-type=module", "-e", seedPerson], { cwd: host, env });
    },
  });
  onTestFinished(first.stop);
  const place = { folder: "Projects/a", set: "1".repeat(32) };
  const subject = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("room-1") });
  const before = proofHost(first, signal);
  await before.run("decisions.record", {
    ...place,
    decision: {
      kind: "value",
      key: decisionKey({ product: "rooms", cell: "note", subject }),
      label: "Hall",
      value: "200 CFM",
      why: "",
    },
    saw: [],
  });
  const opened = await before.run("decisions.folders", { open: place.folder });
  expect(opened).toMatchObject([{ folder: place.folder, sets: [place.set] }]);
  await first.stop();
  expect(existsSync(first.paths.log)).toBe(true);

  const second = await startHostInstance({ web: false, root });
  onTestFinished(second.stop);
  expect(second.instanceId).not.toBe(first.instanceId);
  const after = proofHost(second, signal);
  expect(await after.run("decisions.folders", {})).toEqual(opened);
  expect(JSON.stringify(await after.run("decisions.read", place))).toContain(
    '"recordedBy":"coworker"',
  );
});
