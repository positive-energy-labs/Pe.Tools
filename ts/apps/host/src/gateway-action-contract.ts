import { nativeProcessSchema } from "@pe/agent-contracts";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { refused, StepFailure } from "@pe/host-internal/command-executor";
import { Effect } from "effect";
import { z } from "zod";
import { requireScriptSuccess } from "./operation-script.ts";
import { projectFolderSchema } from "./project-home-action.ts";
import { runSdkBoundary, SdkSession } from "./sdk-session.ts";

const capturedArchiveSchema = z.strictObject({
  bytesBase64: z.string(),
  locator: z.string(),
  folder: z.string().optional(),
});
export const preparedGatewaySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("host-leaf"),
    archive: capturedArchiveSchema.optional(),
    export: z
      .object({
        bytesBase64: z.string(),
        result: z.object({ archivePath: z.string() }).passthrough(),
      })
      .optional(),
    promotedPage: z.string().optional(),
    settingPath: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal("native-leaf"),
    process: nativeProcessSchema,
    sdkSession: z.string().nullish(),
    projectFolder: projectFolderSchema.optional(),
    script: z
      .strictObject({
        sourceBundle: z.strictObject({
          files: z.array(z.strictObject({ path: z.string(), bytesBase64: z.string() })),
        }),
      })
      .optional(),
  }),
]);

/** Whether a native step's answer is a success; the live step and its recovery read share it. */
export const stepCheck = (key: string, input: unknown) => (value: unknown) => {
  if (key === "scripting.execute") requireScriptSuccess(value);
  if (isTemporary(key) && !temporarySucceeded(value))
    throw refused("Temporary lifecycle requires reconciliation");
  if (key === "revit.apply.command.execute") {
    const requested = nativeRequestSchema(key).safeParse(input);
    const reported = nativeResponseSchema(key).safeParse(value);
    if (
      !requested.success ||
      !reported.success ||
      requested.data.commandId !== reported.data.commandId
    )
      throw new StepFailure(
        "Revit did not confirm the requested ribbon command.",
        503,
        "unknown",
        value,
      );
  }
};
export const isTemporary = (key: string) =>
  key === "family.temporary.acquire" || key === "document.temporary.release";
function temporarySucceeded(value: unknown): boolean {
  const status = value && typeof value === "object" && "status" in value ? value.status : undefined;
  return status === "acquired" || status === "borrowed" || status === "released";
}

/** The bridge session now serving the original's SDK session, whatever process it runs in. */
export async function successorOf(bridge: RevitBridge["Service"] | undefined, sdkSession: unknown) {
  if (!bridge || typeof sdkSession !== "string") return undefined;
  const view = await runSdkBoundary(
    SdkSession.resolve(bridge, { sdkSession }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  return view?.processId !== undefined
    ? {
        sdkSessionId: sdkSession,
        pid: view.processId,
        processStartUtcUnixMs: view.processStartUtcUnixMs ?? null,
      }
    : undefined;
}
