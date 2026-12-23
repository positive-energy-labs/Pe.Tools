export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const raw = env.PE_LOCAL_MAX_WORKERS?.trim();
  if (raw === "0" || (env.CI && !raw)) return {};
  const cap = Number(raw);
  return { maxWorkers: raw && Number.isInteger(cap) && cap > 0 ? cap : 4 };
}
