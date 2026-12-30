import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

export interface Stage {
  name: string;
  cwd: string;
  command: [string, ...string[]];
  env?: NodeJS.ProcessEnv;
  cpus?: number;
  after?: string[];
  needs?: string[];
  summaries?: number;
}
export interface StageResult {
  name: string;
  green: boolean;
  seconds: number;
  output: string;
}

const localBin = resolve(import.meta.dirname, "../node_modules/.bin");
process.env.PATH = [localBin, process.env.PATH].join(delimiter);

function stopTree(pid: number) {
  if (process.platform === "win32")
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
}

export async function runStages(label: string, stages: readonly Stage[]): Promise<StageResult[]> {
  const names = new Set(stages.map(({ name }) => name));
  if (names.size !== stages.length) throw new Error(`${label}: stage names must be unique`);
  for (const { name, after, needs } of stages)
    for (const other of [...(after ?? []), ...(needs ?? [])])
      if (!names.has(other)) throw new Error(`${label}: ${name} waits for unknown stage ${other}`);
  const total = Number(process.env.PE_STAGE_CPUS) || availableParallelism();
  const workerCap = Number(process.env.PE_LOCAL_MAX_WORKERS) || total;
  const logs = mkdtempSync(join(tmpdir(), "pe-stages-"));
  const waiting = [...stages];
  const results: StageResult[] = [];
  const times: string[] = [];
  const began = Date.now();
  const done = new Set<string>();
  const running = new Map<string, { pid: number | undefined; cpus: number }>();
  let free = total;
  const removeLogs = () => rmSync(logs, { recursive: true, force: true, maxRetries: 3 });
  const stop = () => {
    for (const { pid } of running.values()) if (pid) stopTree(pid);
    try {
      removeLogs();
    } finally {
      process.exit(130);
    }
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  try {
    await new Promise<void>((finish) => {
      const start = (stage: Stage) => {
        const cpus = Math.min(stage.cpus ?? 1, total);
        const [bin, ...args] = stage.command;
        const started = Date.now();
        const file = join(logs, `${results.length}-${running.size}-${waiting.length}.log`);
        const out = openSync(file, "w");
        const child = spawn(bin, args, {
          cwd: stage.cwd,
          stdio: ["ignore", out, out],
          detached: process.platform !== "win32",
          windowsHide: true,
          shell: process.platform === "win32" && bin !== "python" && bin !== process.execPath,
          env: {
            ...process.env,
            PE_LOCAL_MAX_WORKERS: String(Math.min(cpus, workerCap)),
            DOTNET_PROCESSOR_COUNT: String(cpus),
            ...stage.env,
          },
        });
        free -= cpus;
        running.set(stage.name, { pid: child.pid, cpus });
        let settled = false;
        const settle = (green: boolean, detail: string) => {
          if (settled) return;
          settled = true;
          closeSync(out);
          free += cpus;
          running.delete(stage.name);
          done.add(stage.name);
          const seconds = (Date.now() - started) / 1000;
          const output = readFileSync(file, "utf8");
          results.push({ name: stage.name, green, seconds, output });
          times.push(
            `${((started - began) / 1000).toFixed(0).padStart(5)} s  +${seconds.toFixed(0).padStart(4)} s  ${stage.name}`,
          );
          process.stdout.write(
            `\n== ${label}: ${stage.name} (${stage.command.join(" ")})\n${output}== ${label}: ${stage.name} ${green ? "GREEN" : "RED"} in ${seconds.toFixed(1)}s${detail}\n`,
          );
          next();
        };
        child.once("error", (error) => settle(false, ` (${error.message})`));
        child.once("exit", (code, signal) =>
          settle(code === 0, code === 0 ? "" : ` (exit ${code ?? signal})`),
        );
      };
      const passed = (name: string) =>
        results.some((result) => result.name === name && result.green);
      const next = () => {
        const red = results.some(({ green }) => !green);
        if (!(process.env.CI && red))
          for (const stage of [...waiting]) {
            if (stage.after?.some((name) => !done.has(name))) continue;
            if (stage.needs?.some((name) => !passed(name))) continue;
            if (Math.min(stage.cpus ?? 1, total) > free) break;
            waiting.splice(waiting.indexOf(stage), 1);
            start(stage);
          }
        if (!running.size) finish();
      };
      next();
    });
  } finally {
    process.removeListener("SIGINT", stop).removeListener("SIGTERM", stop);
    removeLogs();
  }
  console.log(
    `\n== ${label}: every stage's start and length, ${((Date.now() - began) / 1000).toFixed(0)} s in all\n${times.sort().join("\n")}`,
  );
  if (waiting.length)
    console.log(
      `\n== ${label}: not run after a red stage: ${waiting.map(({ name }) => name).join(", ")}`,
    );
  return results;
}
