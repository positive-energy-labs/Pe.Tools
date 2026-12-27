import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const root = process.env.PE_TEST_HOME_ROOT;
if (!root) throw new Error("isolated-home/setup.ts needs the isolated-home global setup.");
const home = mkdtempSync(join(root, "file-"));
process.env.PE_TOOLS_PRODUCT_HOME = join(home, "product");
delete process.env.PE_TOOLS_SHARED_ROOT;
delete process.env.PE_AGENT_SHELL;
process.env.LOCALAPPDATA = join(home, "local");
process.env.PE_REVIT_STATE_ROOT = join(home, "sdk");
process.env.PE_SESSION_REGISTRY_ROOT = join(home, "sdk", "registry");
process.env.PE_SESSION_FILES_ROOT = join(home, "sdk", "files");
process.env.PE_SERVICE_STATE_ROOT = join(home, "sdk", "services");
