import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function isolateProductHome() {
  const temp = realpathSync.native(tmpdir());
  if (process.platform === "win32") process.env.TEMP = temp;
  const root = mkdtempSync(join(temp, "pe-test-home-"));
  process.env.PE_TEST_HOME_ROOT = root;
  process.env.PE_TOOLS_PRODUCT_HOME = join(root, "product");
  delete process.env.PE_TOOLS_SHARED_ROOT;
  process.env.LOCALAPPDATA = join(root, "local");
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.PE_SESSION_REGISTRY_ROOT = join(root, "sdk", "registry");
  process.env.PE_SESSION_FILES_ROOT = join(root, "sdk", "files");
  process.env.PE_SERVICE_STATE_ROOT = join(root, "sdk", "services");
  return () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  };
}
