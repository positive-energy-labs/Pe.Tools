import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { BrowserSession } from "@pe/browser";
import { log, openPage, press, shot, startHost, until } from "./crossing-page.ts";
import { exited, stopOwned } from "./owned-runtime.ts";

const OUT = process.env.UNUSED_OUT ?? join(process.cwd(), "../.artifacts/unused-work-values");
mkdirSync(OUT, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "pe-unused-values-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PE_LANE: "dev",
  PE_TOOLS_PRODUCT_HOME: join(root, "user-home"),
  PE_TOOLS_SHARED_ROOT: join(root, "firm"),
  LOCALAPPDATA: join(root, "local"),
  APPDATA: join(root, "appdata"),
  PE_DEV_NO_REVIT: "1",
};
for (const key of [
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_TOOLS_FRONTEND_BASE_URL",
  "PE_SERVICE_LEASE_PATH",
  "PE_HOST_RUNTIME_ROOT",
  "PE_TEST_HOME_ROOT",
  "PE_CONTEXT",
  "T3CODE_PE_AGENT_SHELL",
])
  delete env[key];
const hostDir = new URL("../../apps/host/", import.meta.url);

const other = "UniqueId:other-fan";
function storeOldValues(stateDir: string, fan: string) {
  const paths = readdirSync(stateDir, { recursive: true, encoding: "utf8" }).filter((path) =>
    path.endsWith("pe.db"),
  );
  assert.equal(paths.length, 1);
  const db = new DatabaseSync(join(stateDir, paths[0]!));
  try {
    const work = db.prepare("SELECT id FROM subject WHERE kind = 'fans'").get()!;
    db.prepare(
      `UPDATE subject SET doc_json = json_set(doc_json, ?, 'fast', ?, json(?)) WHERE id = ?`,
    ).run(
      `$.equipmentFlows."${fan}".edit.value`,
      `$.equipmentFlows."${other}"`,
      JSON.stringify({
        edit: { value: "slow", by: "human", at: new Date(0).toISOString(), base: 0 },
      }),
      work.id!,
    );
    db.prepare(
      `UPDATE work_edit SET record_json = json_set(record_json, '$.changes[0].after.value', 'fast')
       WHERE subject_id = ? AND ord = (SELECT max(ord) FROM work_edit WHERE subject_id = ?)`,
    ).run(work.id!, work.id!);
  } finally {
    db.close();
  }
}

let host: ChildProcess | undefined;
let browser: BrowserSession | undefined;
try {
  const seed = JSON.parse(
    execFileSync(process.execPath, ["--import", "jiti/register", "scripts/j10-seed.ts", root], {
      cwd: fileURLToPath(hostDir),
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    })
      .trim()
      .split("\n")
      .at(-1)!,
  ) as { stateDir: string; document: string; fan: string; place: string };
  storeOldValues(seed.stateDir, seed.fan);

  const started = await startHost(hostDir, env, false);
  host = started.host;
  const opened = await openPage(started.origin, join(root, "browser"));
  browser = opened.browser;
  const { page } = opened;
  let service: string | undefined;
  page.subscribe(({ method, params }) => {
    if (method !== "Network.requestWillBeSent") return;
    const { headers } = params.request as { headers: Record<string, string> };
    service ??= new Headers(headers).get("x-pe-runtime-service") ?? undefined;
  });
  await page.send("Network.enable");
  const live = `${started.origin}/fans?place=${seed.place}`;
  await page.send("Page.navigate", { url: live });
  const seen = () =>
    page.evaluate(() => ({
      revision: document.querySelector<HTMLElement>("[data-revision]")?.innerText ?? null,
      unused: [...document.querySelectorAll<HTMLElement>("[data-unused-value] output")].map(
        (line) => line.innerText,
      ),
      alerts: [...document.querySelectorAll<HTMLElement>('[role="alert"]')].map(
        (line) => line.innerText,
      ),
      at: new URL(location.href).searchParams.get("at"),
    }));
  const call = async (path: string, body?: unknown) =>
    JSON.parse(
      await page.evaluate(
        async (url, runtime, data) => {
          const response = await fetch(url, {
            headers: { "content-type": "application/json", "x-pe-runtime-service": runtime },
            ...(data && { method: "POST", body: data }),
          });
          return response.text();
        },
        path,
        service!,
        body === undefined ? "" : JSON.stringify(body),
      ),
    );
  const work = (suffix = "") =>
    `/pe/route-state/fans${suffix}?target=${encodeURIComponent(seed.document)}`;
  await until("the runtime service", async () => service);

  const point = await call("/pe/history", { kind: "captured", document: seed.document });
  assert.ok(point.id, JSON.stringify(point));
  const pointUrl = `${live}&target=${encodeURIComponent(seed.document)}&at=${point.id}`;

  const before = await until(
    "the unused value",
    async () => {
      const now = await seen();
      return now.unused.length ? now : undefined;
    },
    30_000,
  ).catch(async (error) => {
    log(`live ${JSON.stringify(await seen())}`);
    await shot(page, OUT, "live-silent.png");
    throw error;
  });
  log(`live ${JSON.stringify(before)}`);
  assert.equal(before.unused.length, 2);
  for (const [index, id, value] of [
    [0, seed.fan, "fast"],
    [1, other, "slow"],
  ] as const) {
    const said = before.unused[index]!;
    for (const part of ["Unit airflow", `stored value ${value}`, "not used"])
      assert.ok(said.includes(part), `${part} in ${said}`);
    for (const raw of ["equipmentFlows", id, "UniqueId:", "expected number"])
      assert.ok(!said.includes(raw), `${raw} in ${said}`);
  }
  await shot(page, OUT, "live-notice.png");

  await page.send("Page.navigate", { url: pointUrl });
  const recorded = await until(
    "the recorded Work",
    async () => {
      const now = await seen();
      const invalid = now.alerts.some((alert) => alert.includes("expected number"));
      return now.at === point.id && (now.unused.length || invalid) ? now : undefined;
    },
    30_000,
  ).catch(async (error) => {
    log(`point ${JSON.stringify(await seen())}`);
    await shot(page, OUT, "point.png");
    throw error;
  });
  log(`point ${JSON.stringify(recorded)}`);
  await shot(page, OUT, "point.png");
  assert.ok(!recorded.alerts.some((alert) => alert.includes("expected number")));
  assert.equal(recorded.unused.length, 2);
  assert.ok(recorded.unused[0]!.includes("fast"));

  await page.send("Page.navigate", { url: live });
  const showing = (revision: string, count: number) =>
    until(
      `${count} unused at ${revision}`,
      async () => {
        const now = await seen();
        return now.revision === revision && now.unused.length === count ? now : undefined;
      },
      30_000,
    );
  await showing("r2", 2);
  await press(page, { role: "button", name: /^Undo / });
  log(`undone ${JSON.stringify(await showing("r3", 1))}`);
  const answer = await call(work("/apply"), {
    expectedRevision: 3,
    press: crypto.randomUUID(),
    patches: [{ path: ["equipmentFlows", other, "edit"], value: { value: 500 } }],
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  log(`replaced ${JSON.stringify(await showing("r4", 0))}`);
  await shot(page, OUT, "cleared.png");
} finally {
  await browser?.close().catch(() => undefined);
  if (host?.connected) host.disconnect();
  if (host) await exited(host, 15_000).catch(() => stopOwned(host!));
  execFileSync("python", ["tools/clean.py", root], {
    cwd: new URL("../../../", import.meta.url),
    stdio: "inherit",
  });
}
