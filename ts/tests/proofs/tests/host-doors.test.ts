import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { createPeClient } from "@pe/product-catalog/catalog";
import { discoverService } from "@positive-energy/revit-client/pe-service";
import { randomUUID } from "node:crypto";
import { isPidAlive } from "@positive-energy/revit-client/process-identity";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { cloudRecent, recent, seedRecents } from "../recents.inputs.ts";
import { proofHost } from "../src/host.ts";

const started = async () => {
  const instance = await startHostInstance({ web: false });
  onTestFinished(instance.stop);
  return instance;
};
const signal = AbortSignal.timeout(200_000);
const into = { start: { year: "2026", owner: "you", addins: "on" } } as const;

test("each credential opens its own doors only, and an answer arrives whole", async () => {
  const instance = await started();
  const bare = (target: string | URL, init?: RequestInit) =>
    fetch(new URL(target, instance.url), { ...init, redirect: "manual" });
  const status = await bare("/host/status");
  expect([status.status, status.headers.get("content-type")]).toEqual([200, "application/json"]);
  const { serviceName, processId } = (await status.json()) as Record<string, unknown>;
  expect(processId).toBe(instance.pid);
  const service = await discoverService(instance.paths.state, String(serviceName));
  if (!service) throw Error("The Host published no service file.");

  const [cli, anonymous] = [instance, { ...instance, fetch: bare }].map((as) =>
    proofHost(as, signal),
  ) as [ReturnType<typeof proofHost>, ReturnType<typeof proofHost>];
  const plan = { source: cloudRecent("Clinic").path, into, copy: false, unsynced: "keep" } as const;
  expect((await anonymous.refuses("instances.plan-open", plan)).code).toBe("context.missing");
  await expect(cli.refuses("instances.plan-open", plan)).rejects.toThrow("accepted, not refused");

  const token = { "x-pe-service-token": service.token() };
  for (const [path, headers, code] of [
    ["/actions", { [HOST_CONTEXT_HEADER]: "stranger" }, "context.unknown"],
    ["/actions", token, "grant.context-cannot-hold"],
    ["/admin/shutdown", {}, "grant.context-cannot-hold"],
    ["/admin/shutdown", { "x-pe-service-token": "stranger" }, "identity.host"],
  ] as const) {
    const refused = await bare(path, { method: "POST", headers, body: "{}" });
    expect([path, refused.status, refused.headers.get("x-pe-refusal")]).toEqual([path, 403, code]);
    expect(await refused.json()).toMatchObject({ refusal: { code, detail: expect.any(String) } });
  }

  const page = await instance.fetch("/pages", { headers: { accept: "text/html" } });
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(await page.text()).toContain("<h1>Pages</h1>");
  const moved = await instance.fetch("/pages/x");
  expect([moved.status, moved.headers.get("location")]).toEqual([308, `${instance.url}/pages/x/`]);
  const fence = { incarnationId: "closed", openId: "1", keyEpoch: 0 };
  const closed = { kind: "document", key: "closed", fence } as never;
  const onDocument = proofHost(instance, signal, closed);
  expect((await cli.refuses("ducts.snapshot.roster", {})).code).toBe("read.target");
  expect((await onDocument.refuses("ducts.snapshot.roster", {})).code).toBe("document-closed");

  const stopped = await bare("/admin/shutdown", { method: "POST", headers: token });
  expect([stopped.status, await stopped.json()]).toEqual([
    200,
    { shuttingDown: true, lane: "dev" },
  ]);
  await expect.poll(() => isPidAlive(instance.pid), { timeout: 20_000 }).toBe(false);
});

test("recents come from the Host's own home; an exact title wins, an unclear or unusable one is refused", async () => {
  const theirs = mkdtempSync(join(tmpdir(), "pe-theirs-"));
  const revit = join(theirs, "Autodesk", "Revit", "Autodesk Revit 2026");
  mkdirSync(revit, { recursive: true });
  writeFileSync(join(revit, "Revit.ini"), "[Recent File List]\nFile1=/theirs/Private.rvt\n");
  process.env.PE_REVIT_APPDATA = theirs;
  onTestFinished(() => void delete process.env.PE_REVIT_APPDATA);
  const instance = await started();
  const client = createPeClient(instance.url, instance.fetch);
  const listed = async () =>
    (await client.call("documents.list", {})).documents.map(({ title }) => title);

  const { home } = instance.paths;
  const [tower, north] = ["Tower", "Tower North"].map((title) => {
    writeFileSync(join(home, `${title}.rvt`), "never opened");
    return recent(title, join(home, `${title}.rvt`));
  }) as [ReturnType<typeof recent>, ReturnType<typeof recent>];
  const rows = [
    ...[north, tower, cloudRecent("Clinic"), recent("Adrift", "Adrift.rvt")],
    { ...cloudRecent("Lost cloud"), modelGuid: randomUUID(), path: "/models/Lost cloud.rvt" },
    ...[recent("Twin", "/a/Twin.rvt"), recent("Twin", "/b/Twin.rvt")],
  ];
  seedRecents(home, rows);
  expect(await listed()).toEqual(rows.map(({ title }) => title));

  const host = proofHost(instance, signal);
  const asked = (title: string) => ({ source: `recent:${title}`, into, copy: false });
  const says = async (title: string, more = {}) =>
    ((await host.run("instances.plan-open", { ...asked(title), ...more })) as { says: string })
      .says;
  expect(await says("tower")).toContain(`Opens ${tower.path} in a new Revit 2026`);
  expect(await says("north")).toContain(`Opens ${north.path} in a new Revit 2026`);
  expect(await says("clinic", { unsynced: "keep" })).toContain("the cloud model Clinic.rvt");
  for (const [title, why] of [
    ["tow", "ambiguous"],
    ["twin", "ambiguous"],
    ["Private", "No recent document"],
    ["adrift", "no usable path"],
    ["lost cloud", "no usable path"],
  ] as const) {
    const refused = await host.refuses("instances.plan-open", asked(title));
    expect(refused).toEqual({ code: "open.recent", message: expect.stringContaining(why) });
  }
  seedRecents(home, [north]);
  expect(await says("tow")).toContain(`Opens ${north.path} in a new Revit 2026`);
});
