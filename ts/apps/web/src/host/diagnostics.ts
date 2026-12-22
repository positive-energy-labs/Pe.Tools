import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { receiptBodySchema, type ReceiptBody } from "@pe/host-contracts/agent";
import { useSyncExternalStore } from "react";
import { peClient } from "./pe-client";

type Body = Extract<ReceiptBody, { kind: "diagnostic" }>;
export type DiagnosticFact = Omit<Body, "kind" | "localRef" | "readingLeg">;

const browserSessionId = crypto.randomUUID();
const listeners = new Set<() => void>();
let recent: { at: string; code: Body["code"]; message?: string }[] = [];
const snapshot = () => recent;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useDiagnostics = () => useSyncExternalStore(subscribe, snapshot, snapshot);

/** Messages stay in this tab. The host gets one attempt at the closed fact. */
export function reportFault(fact: DiagnosticFact, error?: unknown) {
  const at = new Date().toISOString();
  if (!fact.navigation) {
    const message =
      error === undefined ? undefined : error instanceof Error ? error.message : String(error);
    recent = [{ at, code: fact.code, message }, ...recent].slice(0, 8);
    for (const listener of listeners) listener();
  }
  if (!browserHasDocument()) return;
  const body = receiptBodySchema.safeParse({ ...fact, kind: "diagnostic" }).data;
  if (body?.kind !== "diagnostic") return;
  void peClient
    .response("diagnostics.submit", { body: { browserSessionId, at, body } })
    .then((response) => response.body?.cancel())
    .catch(() => {});
}
