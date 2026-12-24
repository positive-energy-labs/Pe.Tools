import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "@pe/runtime/runtime-owner";

const RESULT_CAP_CHARS = 20_000;
const HEAD_CHARS = 1_500;
const KEYS_CHARS = 700;
const KEEP_MS = 3 * 24 * 3_600_000;

export function capResultText(
  toolId: string,
  result: unknown,
  text: string,
  dir = join(productScratchPath(runtimeRoot()), "tool-output"),
): string {
  if (text.length <= RESULT_CAP_CHARS) return text;
  try {
    const pretty =
      typeof result === "string"
        ? result
        : JSON.stringify(
            result,
            (_, value) =>
              typeof value === "string" && value.length > 500 && value.includes("\n")
                ? value.split("\n")
                : value,
            2,
          );
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = join(
      dir,
      `${toolId}-${stamp}-${Math.random().toString(36).slice(2, 8)}.${typeof result === "string" ? "txt" : "json"}`,
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, pretty, "utf8");
    prune(dir);
    const keys = result && typeof result === "object" ? outline(result) : undefined;
    const head = pretty.slice(0, HEAD_CHARS - (keys?.length ?? 0));
    return JSON.stringify({
      spilled: true,
      note: `The ${text.length}-character result is over the ${RESULT_CAP_CHARS} cap and was written whole to this file as pretty JSON, with long multi-line text split into one array element per line. Read it with offset and limit, or Grep -n it.`,
      path,
      lines: pretty.split("\n").length,
      bytes: Buffer.byteLength(pretty),
      keys,
      head: head.slice(0, head.lastIndexOf("\n") + 1 || HEAD_CHARS),
    });
  } catch (error) {
    console.error("tool-output spill failed", error);
    return text;
  }
}

function outline(result: object): string {
  return Object.entries(result)
    .map(([key, value]) => {
      const sample = Array.isArray(value) ? value[0] : value;
      const count = Array.isArray(value) ? ` [${value.length}]` : "";
      const names =
        sample && typeof sample === "object" ? ` {${Object.keys(sample).join(", ")}}` : "";
      return key + count + names;
    })
    .join(", ")
    .slice(0, KEYS_CHARS);
}

function prune(dir: string): void {
  const cutoff = Date.now() - KEEP_MS;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
  }
}
