import { mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vite-plus/test/node";
import testLane from "../test-lane.ts";

const memory = "/dev/shm";
const memoryFloor = 4 * 2 ** 30;

function memoryTemp(): string | undefined {
  if (process.platform !== "linux" || process.env.PE_TEST_TMPDIR === "disk") return;
  try {
    const { bavail, bsize } = statfsSync(memory);
    if (bavail * bsize < memoryFloor) return;
    for (const name of readdirSync(memory)) {
      const owner = /^pe-test-(\d+)-/.exec(name)?.[1];
      if (owner && !running(Number(owner)))
        rmSync(join(memory, name), { recursive: true, force: true });
    }
    return memory;
  } catch {
    return;
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

export function isolateProductHome() {
  const temp = realpathSync.native(tmpdir());
  if (process.platform === "win32") process.env.TEMP = temp;
  const root = mkdtempSync(join(memoryTemp() ?? temp, `pe-test-${process.pid}-`));
  if (process.platform !== "win32") process.env.TMPDIR = root;
  process.env.PE_TEST_HOME_ROOT = root;
  process.env.PE_TOOLS_PRODUCT_HOME = join(root, "product");
  delete process.env.PE_TOOLS_SHARED_ROOT;
  process.env.LOCALAPPDATA = join(root, "local");
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.PE_REVIT_STATE_ROOT = join(root, "sdk");
  process.env.PE_SESSION_REGISTRY_ROOT = join(root, "sdk", "registry");
  process.env.PE_SESSION_FILES_ROOT = join(root, "sdk", "files");
  process.env.PE_SERVICE_STATE_ROOT = join(root, "sdk", "services");
  return () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  };
}

export default async function setup(project: TestProject) {
  await testLane(project);
  return isolateProductHome();
}
