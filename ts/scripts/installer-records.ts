import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function withReasons(records: string, prove: () => void) {
  try {
    prove();
  } catch (error) {
    const file = join(records, "phases.json");
    const phases: { name: string; status: string; detail: unknown }[] = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
      : [];
    const red = phases.filter(({ status }) => status !== "passed");
    const reasons = red.map(
      (phase) => `${phase.status}: ${phase.name}: ${JSON.stringify(phase.detail)}`,
    );
    throw new Error([`Records kept in ${records}`, ...reasons].join("\n"), { cause: error });
  }
}
