import { call } from "./ipc.ts";
export function readDocument(input: {
  path: string;
  documentKey?: string;
  pages?: string;
  parser?: "liteparse" | "llamaparse";
  crop?: { top?: number; left?: number; right?: number; bottom?: number };
}) {
  return call<{ text: string; warnings?: { code: "no-text-layer"; page: number }[] }>(
    "documents.read",
    input,
  );
}
