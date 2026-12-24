import { spawnHostChild, type ChildProcess } from "@pe/host-internal/host-child";
import { podNodeArgs } from "@pe/host-contracts/node/service-identity";
import { join } from "node:path";
import { activePackages, listPackages, productPodsRoots } from "./pod-index.ts";

export function runPodJobs(everyMs = 60_000) {
  const jobs = new Map<string, { at: number; child?: ChildProcess }>();
  const tick = async () => {
    const listing = await listPackages({ podsRoots: productPodsRoots(), wait: "background" });
    for (const pod of await activePackages(listing.packages))
      for (const { sourcePath, everyMinutes } of pod.jobs) {
        const file = join(pod.directory, sourcePath);
        const held = jobs.get(file);
        if (held?.child || Date.now() - (held?.at ?? 0) < everyMinutes * 60_000) continue;
        const child = spawnHostChild("pod-job", process.execPath, podNodeArgs(file), {
          cwd: pod.directory,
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
    clearTimeout(first);
    clearInterval(timer);
    for (const { child } of jobs.values()) child?.kill();
  };
}
