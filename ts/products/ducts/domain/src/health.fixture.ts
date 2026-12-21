import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DuctSnapshot } from "./types.ts";

const DIR = join(__dirname, "fixtures");
const OUT = join(DIR, "synthetic-health.json");
const IN = join(DIR, "synthetic-health-inputs.json");
type Health = Pick<DuctSnapshot, "issues" | "tolerances">;
type Input = {
  nodes: readonly unknown[];
  segments: readonly unknown[];
  tolerances?: { candidateBoxIn?: number };
};

const fnv = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};
const read = <T>(file: string): Record<string, T> =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, T>) : {};

export function withHealth<T extends Pick<DuctSnapshot, "nodes" | "segments">>(
  s: T,
  tolerances?: Input["tolerances"],
): T & Health {
  const input: Input = {
    nodes: s.nodes.map(({ uniqueId: _identity, ...geometry }) => geometry),
    segments: s.segments.map(({ uniqueId: _identity, ...geometry }) => geometry),
    ...(tolerances ? { tolerances } : {}),
  };
  const json = JSON.stringify(input);
  const key = `${fnv(json)}-${json.length}`;
  const health = read<Health>(OUT)[key];
  if (health) return { ...s, ...health };
  if (process.env.PE_WRITE_FIXTURES === "1") {
    writeFileSync(IN, `${JSON.stringify({ ...read<Input>(IN), [key]: input }, null, 1)}\n`);
    return { ...s, issues: [] } as T & Health;
  }
  throw new Error(
    `no C# health for synthetic graph ${key}; see health.fixture.ts to record it (PE_WRITE_FIXTURES=1)`,
  );
}
