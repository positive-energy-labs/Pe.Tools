import { wait } from "./owned-runtime.ts";

export const log = (line: string) => process.stdout.write(`${line}\n`);

export const until = async <T>(
  what: string,
  check: () => Promise<T | undefined | false>,
  ms = 120_000,
) => wait(async () => (await check()) || undefined, what, ms) as Promise<T>;
