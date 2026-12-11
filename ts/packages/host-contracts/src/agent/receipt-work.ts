import { workKeySchema, workKey, type WorkKey } from "./route-state.ts";
import type { RetainedWorkKey } from "./receipt-evidence.ts";

/** Read association only, using the exact stored Work key. */
export function sameReceiptWork(original: RetainedWorkKey, current: WorkKey): boolean {
  const fresh = workKeySchema.safeParse(original);
  return fresh.success && workKey(fresh.data) === workKey(current);
}
