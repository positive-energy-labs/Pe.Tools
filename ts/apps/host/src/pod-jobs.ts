import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import {
  installedNodeApp,
  podNodeArgs,
  podSdkDirectory,
  podTsconfigPath,
} from "@pe/host-contracts/node/service-identity";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activePackages, listPackages, productPodsRoots } from "./pod-index.ts";

function pointEditorsAtSdk() {
  if (process.platform !== "win32" || (!installedNodeApp() && existsSync(podTsconfigPath))) return;
  mkdirSync(dirname(podTsconfigPath), { recursive: true });
  writeFileSync(
    podTsconfigPath,
    `${JSON.stringify({ extends: `${podSdkDirectory().replaceAll("\\", "/")}/tsconfig.json` })}\n`,
  );
}

export function runPodJobs(everyMs = 60_000) {
  try {
    pointEditorsAtSdk();
  } catch (error) {
    console.warn(`pe-plugin: could not write ${podTsconfigPath}: ${String(error).slice(0, 300)}`);
  }
  const jobs = new Map<string, { at: number; child?: ChildProcess }>();
  let stopped = false;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await start();
    } finally {
      ticking = false;
    }
  };
  const start = async () => {
    const listing = await listPackages({ podsRoots: productPodsRoots(), wait: "background" });
    const pods = await activePackages(listing.packages);
    if (stopped) return;
    const wanted = new Set(
      pods.flatMap((pod) => pod.jobs.map((job) => join(pod.directory, job.sourcePath))),
    );
    for (const [file, { child }] of jobs) if (!wanted.has(file)) child?.kill();
    for (const pod of pods)
      for (const { sourcePath, everyMinutes } of pod.jobs) {
        const file = join(pod.directory, sourcePath);
        const held = jobs.get(file);
        if (held?.child || Date.now() - (held?.at ?? 0) < everyMinutes * 60_000) continue;
        const child = spawnHostChild("pod-job", process.execPath, podNodeArgs(file), {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        });
        let said = "";
        child.stderr?.on("data", (chunk) => (said = (said + String(chunk)).slice(-600)));
        const done = (problem: string | false) => {
          if (problem) console.warn(`pe-plugin: Pod job ${file} ${problem}: ${said.trim()}`);
          jobs.set(file, { at: jobs.get(file)?.at ?? 0 });
        };
        child.on("error", (error) => done(String(error)));
        child.on("exit", (code) => done(code !== 0 && `exited ${code}`));
        jobs.set(file, { at: Date.now(), child });
      }
  };
  const warn = (error: unknown) =>
    console.warn(`pe-plugin: Pod jobs could not start: ${String(error).slice(0, 300)}`);
  const first = setTimeout(() => void tick().catch(warn), 15_000);
  const timer = setInterval(() => void tick().catch(warn), everyMs);
  first.unref();
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    for (const { child } of jobs.values()) child?.kill();
  };
}
