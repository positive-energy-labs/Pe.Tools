/**
 * The Vitest worker cap every Vite config reads. `machine.py run` exports PE_LOCAL_MAX_WORKERS from
 * the host's CPUs and memory (reservation.worker_cap). CI and `0` mean uncapped: Vitest's own default.
 */
export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const raw = env.PE_LOCAL_MAX_WORKERS?.trim();
  if (env.CI || raw === "0") return {};
  const cap = Number(raw);
  return { maxWorkers: raw && Number.isInteger(cap) && cap > 0 ? cap : 4 };
}
