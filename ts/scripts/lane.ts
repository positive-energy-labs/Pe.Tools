import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

const reservation = resolve(import.meta.dirname, "../../.agents/skills/execute/reservation.py");

export async function takeLane(lane: "suite" | "build") {
  if (process.platform === "win32" || process.env.PE_MACHINE_LANE || process.env.GITHUB_ACTIONS)
    return;
  const holder = spawn(
    "python",
    [reservation, "hold", lane, String(process.pid), ...process.argv.slice(1)],
    { stdio: ["pipe", "pipe", "inherit"], windowsHide: true },
  );
  const refused = once(holder, "exit").then(([code]) => {
    throw new Error(`The ${lane} lane was not taken: ${reservation} exited ${code}`);
  });
  const [environment] = await Promise.race([once(holder.stdout, "data"), refused]);
  refused.catch(() => {});
  Object.assign(process.env, JSON.parse(String(environment)));
  holder.unref();
  for (const pipe of [holder.stdin, holder.stdout])
    if ("unref" in pipe && typeof pipe.unref === "function") pipe.unref();
}
