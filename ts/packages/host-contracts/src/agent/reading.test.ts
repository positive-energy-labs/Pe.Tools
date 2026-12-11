import { describe, expect, it } from "vite-plus/test";
import { instancesReading } from "./instances.ts";
import { sdkReadingSchema } from "./reading.ts";

const perSession = ["documents", "dialogs", "logs", "ops"] as const;
const machineWide = ["sessions", "doctor", "recents"] as const;

describe("SDK readings", () => {
  it.each(perSession)("refuses a %s reading that names no session", (read) => {
    const parsed = sdkReadingSchema.safeParse({ kind: "sdk", read });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toContainEqual(["session"]);
    expect(instancesReading.input.safeParse({ read }).success).toBe(false);
  });

  it.each(perSession)("admits a %s reading that names its session", (read) => {
    expect(sdkReadingSchema.parse({ kind: "sdk", read, session: { id: "s1" } }).read).toBe(read);
    expect(instancesReading.input.safeParse({ read, session: { pid: 42 } }).success).toBe(true);
  });

  it.each(machineWide)("admits a machine-wide %s reading without a session", (read) => {
    expect(sdkReadingSchema.parse({ kind: "sdk", read }).read).toBe(read);
  });
});
