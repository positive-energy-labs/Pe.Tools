import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { hostReadOpKeys } from "@pe/host-contracts/generated";
import { commandTable } from "@pe/host-contracts/agent/command-axes";
import { commands } from "@pe/product-catalog/actions";
import { isAnyOperationKey, tsOnlyOperationSchemas } from "@pe/product-catalog/operations";
import { proofHost, routeOf } from "../src/host.ts";
import { openPage } from "../src/page.ts";

const started = async (sharedRoot?: string) => {
  const instance = await startHostInstance({ web: false, sharedRoot });
  onTestFinished(instance.stop);
  return instance;
};
const signal = AbortSignal.timeout(200_000);

test("two Hosts share a project folder; a decision made on one is read on the other", async () => {
  const shared = mkdtempSync(join(tmpdir(), "pe-shared-"));
  const folder = "Projects/a";
  mkdirSync(join(shared, "Software", "Pe.Tools", "Settings"), { recursive: true });
  mkdirSync(join(shared, folder), { recursive: true });
  const [one, two] = (await Promise.all([started(shared), started(shared)])).map((instance) =>
    proofHost(instance, signal),
  ) as [ReturnType<typeof proofHost>, ReturnType<typeof proofHost>];
  const place = { folder, set: "1".repeat(32) };
  const mine = await one.run("decisions.read", place);
  expect(mine).toEqual(await two.run("decisions.read", place));
  expect(await one.refuses("loads.report", { path: join(shared, "nosuch.r10") })).toMatchObject({
    message: expect.stringMatching(/\S/),
  });
  await expect(one.run("loads.report", { path: join(shared, "nosuch.r10") })).rejects.toMatchObject(
    { outcome: "assertion-failed", message: expect.stringContaining("loads.report") },
  );
  await expect(one.refuses("decisions.read", place)).rejects.toThrow("accepted, not refused");
  expect((await one.refuses("rooms.house", {})).message).toMatch(/\S/);
  await one.run("settings.tiers.write", {
    owner: "ducts",
    tier: "firm",
    path: ["designFriction"],
    value: 0.14,
    expectedSha256: null,
  });
  const { tiers } = await two.run("settings.tiers.read", { owner: "ducts" });
  expect(tiers.find(({ tier }) => tier === "firm")?.json).toMatchObject({ designFriction: 0.14 });
});

test("every catalogued key goes to the one route on which the Host takes it", () => {
  const sent = (route: string) => Object.keys(commandTable).filter((key) => routeOf(key) === route);
  const native = (key: string) =>
    !Object.hasOwn(tsOnlyOperationSchemas, key) &&
    !Object.hasOwn(commands, key) &&
    Object.hasOwn(commandTable, key);
  expect(sent("actions.admit")).toEqual(expect.arrayContaining(Object.keys(commands)));
  expect(sent("operation.call").filter(native).toSorted()).toEqual(
    hostReadOpKeys.filter(native).toSorted(),
  );
  expect(sent("reads.value").filter(isAnyOperationKey)).toEqual([]);
  expect(routeOf("work.stagePlan")).toBe("actions.admit");
  expect(routeOf("project.home.set")).toBe("actions.admit");
});

test("a Host that dies during a proof is the product's failure, with its log", async () => {
  const instance = await started();
  const host = proofHost(instance, signal);
  process.kill(instance.pid, "SIGKILL");
  await delay(200);
  await expect(host.refuses("rooms.house", {})).rejects.toMatchObject({
    outcome: "assertion-failed",
    message: expect.stringContaining("The Host exited."),
  });
});

test("a page is driven as a person would, and its own errors fail the proof", async () => {
  const checks: (() => void)[] = [];
  const page = await openPage(
    `data:text/html,${encodeURIComponent(`<label>File <input id="file"></label>
      <select aria-label="Room"><option>Pick</option></select><p id="said"></p>
      <script>
        const room = document.querySelector("select");
        const said = document.getElementById("said");
        setTimeout(() => room.add(new Option("Hall", "hall")), 500);
        room.onchange = (event) => (said.textContent = room.value + event.isTrusted);
        file.onkeydown = ({ key }) => key === "Enter" && setTimeout(() => { throw Error("boom " + file.value) });
      </script>`)}`,
    {
      signal,
      evidence: mkdtempSync(join(tmpdir(), "pe-page-")),
      cleanup: (_, run) => void onTestFinished(async () => void (await run())),
      check: (run) => void checks.push(run),
      watch: () => {},
      revit: () => {},
    },
  );
  await page.choose({ role: "combobox", name: "Room" }, "hall");
  expect(await page.text()).toContain("halltrue");
  for (const check of checks) check();
  await page.type({ role: "textbox", name: "File" }, "v1.r10", { submit: true });
  const complaint = () => {
    try {
      checks[0]!();
    } catch (error) {
      return (error as Error).message;
    }
  };
  await expect.poll(complaint).toContain("boom v1.r10");
});
