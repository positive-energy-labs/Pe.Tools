export function localMaxWorkers(env: NodeJS.ProcessEnv = process.env): { maxWorkers?: number } {
  const raw = env.PE_LOCAL_MAX_WORKERS?.trim();
  if (env.CI || raw === "0") return {};
  const cap = Number(raw);
  return { maxWorkers: raw && Number.isInteger(cap) && cap > 0 ? cap : 4 };
}
