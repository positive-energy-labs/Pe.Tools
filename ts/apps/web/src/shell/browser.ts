import {
  browserHandbackPath,
  browserHandoffPath,
  browserHandoffReading,
  browserHandoffState,
  browserSignOutPath,
  browserSignOutResult,
} from "@pe/agent-contracts/browser";
import { hostFetch, isMissingHostContext } from "@pe/web-kernel/host/runtime";
import { z } from "zod";

const browserActionRefusal = z.object({ text: z.string() });

export async function readBrowserHandoff(lookup: URLSearchParams, signal: AbortSignal) {
  const response = await hostFetch(`${browserHandoffPath}?${lookup}`, { signal });
  if (response.ok)
    return {
      kind: "reading",
      reading: browserHandoffReading.parse(await response.json()),
    } as const;
  if (await isMissingHostContext(response)) return { kind: "unreachable" } as const;
  throw Error("This handoff is available on the computer with the browser.");
}

export async function actOnBrowserHandoff(
  thread: string,
  handoff: string,
  action: "focus" | "handback" | "stop",
) {
  const handback = action === "handback";
  const response = await hostFetch(handback ? browserHandbackPath : browserHandoffPath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ thread, handoff, ...(!handback && { action }) }),
  });
  const payload: unknown = await response.json();
  if (response.ok) return browserHandoffState.parse(payload);
  const refusal = browserActionRefusal.safeParse(payload);
  throw Error(
    refusal.success ? refusal.data.text : "Could not complete the browser action. Try again.",
  );
}

export async function signOutBrowser() {
  const response = await hostFetch(browserSignOutPath, { method: "POST" });
  return browserSignOutResult.parse(await response.json());
}
