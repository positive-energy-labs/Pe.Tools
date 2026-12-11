import { availableParallelism } from "node:os";

/** Worker counts use ASCII decimal safe integers. Invalid values count as unset. */
function workerCount(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text || !/^[0-9]+$/.test(text)) return undefined;
  const count = Number(text);
  return Number.isSafeInteger(count) ? count : undefined;
}

/** Managed launches set the cap before Vite loads. CI and zero use Vitest's own default. */
export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const cap = workerCount(env.PE_LOCAL_MAX_WORKERS);
  if (env.CI || cap === 0) return {};
  return { maxWorkers: cap ?? 4 };
}

/** TLC uses a positive explicit override, then the granted cap, then its default of up to 24. */
export function tlcWorkers(env: NodeJS.ProcessEnv = process.env): number {
  if (env.PE_TLA_WORKERS !== undefined) {
    const explicit = workerCount(env.PE_TLA_WORKERS);
    if (!explicit) throw new Error("PE_TLA_WORKERS must be a positive safe integer");
    return explicit;
  }
  return workerCount(env.PE_LOCAL_MAX_WORKERS) || Math.min(24, availableParallelism());
}
