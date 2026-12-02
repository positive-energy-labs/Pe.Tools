import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CdpClient } from "./cdp.ts";

const object = z.record(z.string(), z.unknown());
const fields = (value: unknown) => object.safeParse(value).data ?? {};
async function edit(
  path: string,
  patch: (value: Record<string, unknown>) => Record<string, unknown>,
) {
  const stored = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  });
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(patch(object.parse(JSON.parse(stored)))), {
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function prepareContentProfile(profile: string) {
  await edit(join(profile, "Local State"), (state) => ({
    ...state,
    dns_over_https: { mode: "off" },
    async_dns: { enabled: false },
    select_file_dialogs: { allowed: false },
  }));
  await edit(join(profile, "Default", "Preferences"), (state) => {
    const profile = fields(state.profile);
    const defaults = fields(profile.default_content_setting_values);
    const settings = fields(profile.content_settings);
    return {
      ...state,
      select_file_dialogs: { allowed: false },
      profile: {
        ...profile,
        default_content_setting_values: { ...defaults, clipboard: 2, file_system_read_guard: 2 },
        content_settings: {
          ...settings,
          exceptions: { ...fields(settings.exceptions), clipboard: {}, file_system_read_guard: {} },
        },
      },
    };
  });
}

function restrictDocument() {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"])
    Object.defineProperty(globalThis, name, {
      value: undefined,
      configurable: false,
      writable: false,
    });
  for (const event of ["paste", "drop"]) {
    globalThis.addEventListener(
      event,
      (input) => {
        input.preventDefault();
        input.stopImmediatePropagation();
      },
      true,
    );
  }
}

/** Install before the first navigation and keep child target setup independent of tab leases. */
export async function restrictContentTargets(cdp: CdpClient, onFailure: () => void) {
  const attach = {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "page" }, { type: "iframe" }],
  };
  const setup = async (sessionId: string, type: "tab" | "page" | "iframe") => {
    const send = (method: string, params: Record<string, unknown>) =>
      cdp.sendRaw(method, params, { sessionId });
    if (type === "tab") {
      await send("Target.setAutoAttach", attach);
      await send("Runtime.runIfWaitingForDebugger", {});
      return;
    }
    await send("Page.enable", {});
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${restrictDocument.toString()})()`,
      runImmediately: true,
    });
    await send("Page.setInterceptFileChooserDialog", { enabled: true, cancel: true });
    await send("Target.setAutoAttach", attach);
    await send("Runtime.runIfWaitingForDebugger", {});
  };
  const startup = new Set<Promise<void>>();
  cdp.subscribe((event) => {
    if (event.method !== "Target.attachedToTarget") return;
    const result = z
      .object({
        sessionId: z.string(),
        targetInfo: z.object({ type: z.enum(["tab", "page", "iframe"]) }),
      })
      .safeParse(event.params);
    if (!result.success) return;
    const pending = setup(result.data.sessionId, result.data.targetInfo.type);
    startup.add(pending);
    void pending.then(
      () => startup.delete(pending),
      () => {
        startup.delete(pending);
        onFailure();
      },
    );
  });
  await cdp.send("Target.setAutoAttach", { ...attach, filter: [{ type: "tab" }] });
  while (startup.size) await Promise.all(startup);
}
