import { availableParallelism } from "node:os";

/**
 * Worker counts every local test and model-check entry reads. One grammar: a decimal integer
 * (`^[0-9]+$`); anything else counts as unset. The heavy-command launcher (`ts/scripts/launch.ts`)
 * exports PE_LOCAL_MAX_WORKERS as its grant before any tool starts; `machine.py run` exports its cap.
 * Reading it here never spawns anything, so config loads stay cheap.
 */
function workerCount(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  return text && /^[0-9]+$/.test(text) ? Number(text) : undefined;
}

/** Vitest's cap. CI and `0` mean uncapped (Vitest's own default); unset or malformed means 4. */
export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const cap = workerCount(env.PE_LOCAL_MAX_WORKERS);
  if (env.CI || cap === 0) return {};
  return { maxWorkers: cap ?? 4 };
}

/**
 * TLC's workers: PE_TLA_WORKERS (a positive measurement override) wins; else a positive
 * PE_LOCAL_MAX_WORKERS; else, when the caller left the choice to the tool (unset or 0), at most 24.
 */
export function tlcWorkers(env: NodeJS.ProcessEnv = process.env): number {
  if (env.PE_TLA_WORKERS?.trim()) {
    const explicit = workerCount(env.PE_TLA_WORKERS);
    if (!explicit) throw new Error("PE_TLA_WORKERS must be a positive integer");
    return explicit;
  }
  return workerCount(env.PE_LOCAL_MAX_WORKERS) || Math.min(24, availableParallelism());
}
