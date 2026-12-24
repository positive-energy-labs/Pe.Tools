import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import {
  installedNodeApp,
  podNodeArgs,
  podSdkDirectory,
  podTsconfigPath,
} from "@pe/host-contracts/node/service-identity";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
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
      pods.flatMap((pod) =>
        pod.entrypoints.flatMap((each) =>
          each.everyMinutes ? [join(pod.directory, each.sourcePath)] : [],
        ),
      ),
    );
    for (const [file, { child }] of jobs) if (!wanted.has(file)) child?.kill();
    for (const pod of pods)
      for (const { sourcePath, everyMinutes } of pod.entrypoints) {
        if (!everyMinutes) continue;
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

export function runPodScript(
  file: string,
  {
    context,
    input,
    timeoutSeconds = 120,
  }: { context: string; input?: unknown; timeoutSeconds?: number },
) {
  return new Promise<{ exitCode: number | null; output: unknown; problems: string }>((resolve) => {
    const child = spawnHostChild(
      "pod-script",
      process.execPath,
      [...podNodeArgs(file), JSON.stringify(input ?? {})],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, [HOST_CONTEXT_VARIABLE]: context },
      },
    );
    let out = "";
    let problems = "";
    child.stdout?.on("data", (chunk) => (out = (out + String(chunk)).slice(0, 64_000)));
    child.stderr?.on("data", (chunk) => (problems = (problems + String(chunk)).slice(-4000)));
    const timer = setTimeout(() => child.kill(), timeoutSeconds * 1000);
    const done = (exitCode: number | null, failure = "") => {
      clearTimeout(timer);
      let output: unknown = out.trim();
      try {
        output = JSON.parse(out);
      } catch {}
      resolve({ exitCode, output, problems: (problems + failure).trim() });
    };
    child.on("error", (error) => done(null, String(error)));
    child.on("exit", (code) =>
      done(code, code === null ? `stopped after ${timeoutSeconds} s` : ""),
    );
  });
}
