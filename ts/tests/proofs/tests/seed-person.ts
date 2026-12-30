import { execFileSync } from "node:child_process";

const host = new URL("../../../apps/host/", import.meta.url);
const code = `
  const { resolveDesktopHostConfig } = await import("./src/desktop-config.ts");
  const { lastPersonState, sawPerson } = await import("./src/last-person.ts");
  sawPerson(lastPersonState(resolveDesktopHostConfig()), "coworker");`;

export const seedPerson = (env: NodeJS.ProcessEnv) =>
  void execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: host, env });
