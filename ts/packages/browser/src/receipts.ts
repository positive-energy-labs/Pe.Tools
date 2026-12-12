import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readStateAsync, stateValue, updateState, stateKind } from "@pe/host-contracts/node/kinds";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { z } from "zod";
type PublicationName = "session.json" | "terminal.json" | "closing.json" | "attached-cleanup.json";
const receiptKind = stateKind({
  schema: z.unknown(),
  place: (name: PublicationName) => `Browser ${name}`,
  segments: (name: PublicationName) => [name],
});
import type { SessionReceipt } from "./browser.ts";
import { BrowserError } from "./errors.ts";
// One owner budget covers graceful root exit, joined job termination, and profile cleanup.
export const CLOSE_BUDGET_MS = 60000;
const closingSchema = z.object({ deadlineMs: z.int().nonnegative(), receiptId: z.string() });
const cleanupSchema = z.object({
  remainingOwned: z.array(z.string()),
  errors: z.array(z.string()),
});
const sessionSchema: z.ZodType<SessionReceipt> = z.object({
  info: z.object({
    id: z.string().min(1),
    receiptId: z.string().min(1),
    custody: z.enum(["owned", "attached"]),
    mode: z.enum(["headless", "visible", "attached"]),
    endpoint: z.string(),
    temporaryProfile: z.boolean(),
    receipt: z.string().min(1),
    createdAt: z.iso.datetime(),
    pid: z.int().positive().optional(),
    executablePath: z.string().optional(),
    browserVersion: z.string().optional(),
    targetId: z.string().optional(),
    viewport: z.object({ width: z.number(), height: z.number() }).optional(),
    profile: z.string().optional(),
    keeperPid: z.int().positive().optional(),
    guardianPid: z.int().positive().optional(),
  }),
  token: z.string().min(1),
  controlPort: z.int().min(0).max(65535),
  status: z.enum(["active", "closed"]),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  errorData: z.unknown().optional(),
  appCleanup: z.object({ manifestId: z.string(), error: z.string().optional() }).optional(),
});
async function readJsonPublication<T>(path: string, schema: z.ZodType<T>) {
  return stateValue(
    await readStateAsync(path, (bytes) => schema.parse(JSON.parse(bytes.toString("utf8")))),
  );
}
export async function readClosingState(file: string) {
  return readJsonPublication(join(dirname(file), "closing.json"), closingSchema);
}

async function readPublication(file: string, optional: boolean): Promise<string | undefined> {
  const deadline = Date.now() + 1500;
  while (true) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && optional) return undefined;
      // Windows may briefly deny opening a just-published file. Never hide bad JSON or ACL errors.
      if (!["EBUSY", "EPERM", "ENOENT"].includes(code ?? "") || Date.now() >= deadline) throw error;
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

export async function readSessionReceipt(
  file: string,
  allowMissing = false,
  requireKeeperTerminal = false,
): Promise<SessionReceipt | undefined> {
  const terminal = await readJsonPublication(
    join(dirname(file), "terminal.json"),
    sessionSchema.refine((receipt) => receipt.status === "closed"),
  );
  const receipt = terminal ?? (await readJsonPublication(file, sessionSchema));
  if (!receipt) {
    if (allowMissing) return undefined;
    throw new BrowserError("InvalidReceipt", `No readable browser receipt at ${file}`, {
      outcome: "not-sent",
    });
  }
  if (
    !requireKeeperTerminal &&
    !terminal &&
    receipt.status === "active" &&
    receipt.info.custody === "owned"
  ) {
    const guardian = await readPublication(join(dirname(file), "guardian-cleanup.txt"), true);
    if (guardian === "clean") return { ...receipt, status: "closed" };
  }
  if (
    !requireKeeperTerminal &&
    !terminal &&
    receipt.status === "active" &&
    receipt.info.custody === "attached"
  ) {
    const cleanup = await readJsonPublication(
      join(dirname(file), "attached-cleanup.json"),
      cleanupSchema,
    );
    if (cleanup) {
      return {
        ...receipt,
        status: "closed",
        ...(cleanup.errors.length || cleanup.remainingOwned.length
          ? {
              error: "Attached guardian could not certify complete target cleanup",
              errorCode: "CleanupFailed",
              errorData: cleanup,
            }
          : {}),
      };
    }
  }
  return receipt;
}

/** Ready and terminal are immutable separate publications, each with one writer. */
export async function publishJson(
  storage: StateDirectory,
  name: PublicationName,
  value: unknown,
): Promise<void> {
  updateState(
    receiptKind.in(storage, name),
    () => JSON.stringify(value, null, 2),
    (bytes) => bytes,
  );
}
export async function publishSessionReceipt(
  storage: StateDirectory,
  receipt: SessionReceipt,
): Promise<void> {
  await publishJson(
    storage,
    receipt.status === "closed" ? "terminal.json" : "session.json",
    receipt,
  );
}
