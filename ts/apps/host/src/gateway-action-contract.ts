import { nativeProcessSchema } from "@pe/host-contracts/agent";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import { refused, StepFailure, type CommandFleet } from "@pe/host-internal/product";
import { Effect } from "effect";
import { z } from "zod";
import { fleetResolveSession } from "./fleet-helpers.ts";
import { requireScriptSuccess } from "./operation-script.ts";
import { projectFolderSchema } from "./project-home-action.ts";

const capturedArchiveSchema = z.strictObject({
  bytesBase64: z.string(),
  locator: z.string(),
  folder: z.string().optional(),
});
const promotedPageSchema = z.strictObject({
  id: z.string(),
  page: z.string(),
  source: z.string(),
  files: z.array(z.strictObject({ path: z.string(), bytesBase64: z.string() })),
  scratch: z.array(z.strictObject({ path: z.string(), sha256: z.string() })),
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
    promote: promotedPageSchema.optional(),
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
const isTemporary = (key: string) =>
  key === "family.temporary.acquire" || key === "document.temporary.release";
function temporarySucceeded(value: unknown): boolean {
  const status = value && typeof value === "object" && "status" in value ? value.status : undefined;
  return status === "acquired" || status === "borrowed" || status === "released";
}

/** The fleet session now serving the original's SDK session, whatever process it runs in. */
async function successorOf(fleet: CommandFleet | undefined, sdkSession: unknown) {
  if (!fleet || typeof sdkSession !== "string") return undefined;
  // effect-edge: island, phase 5
  const view = await Effect.runPromise(
    fleetResolveSession(fleet, { sdkSession }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  return view
    ? {
        sdkSessionId: sdkSession,
        pid: view.processId,
        processStartUtcUnixMs: view.processStartUtcUnixMs,
      }
    : undefined;
}
