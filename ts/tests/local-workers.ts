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
