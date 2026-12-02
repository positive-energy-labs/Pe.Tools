import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { homeSdkRequest } from "../src/revit-home.ts";

const { home, args } = z
  .object({ home: z.string().min(1), args: z.array(z.string()) })
  .parse(JSON.parse(readFileSync(0, "utf8")));
try {
  console.log(JSON.stringify(await homeSdkRequest(join(home, "Revit", "recents.json"), args)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
