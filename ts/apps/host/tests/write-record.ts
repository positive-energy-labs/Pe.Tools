import type { Touched } from "@pe/host-contracts/agent";
import { DOC_FENCE, DOC_KEY } from "./action-host.ts";

export type WriteReceipt = Extract<Touched, { kind: "wrote" }>["record"];

const element = (id: number) => ({ id, uniqueId: `3f2b1c9e-0000-4000-8000-${id}-000${id}` });
const elements = (ids: readonly number[]) => ({
  elements: ids.map(element),
  total: ids.length,
  unknown: 0,
});
export const writeState = (revision: number) => ({
  basis: { key: DOC_KEY, source: DOC_KEY, fence: DOC_FENCE, revision },
  versionGuid: "7d0e6d0a-3c56-4f0e-9d6b-0b1f1f7b2a10",
  saveNumber: 12,
});

export const writeRecord = (
  transactions: string[],
  ids: { added?: number[]; modified?: number[]; deleted?: number[] } = {},
  more: Partial<WriteReceipt> = {},
): WriteReceipt => ({
  added: elements(ids.added ?? []),
  modified: elements(ids.modified ?? []),
  deleted: elements(ids.deleted ?? []),
  transactions,
  kept: true,
  summary: "Committed.",
  gap: false,
  before: writeState(7),
  after: writeState(8),
  failures: [],
  overlapped: false,
  ...more,
});

export const wrote = (...given: Parameters<typeof writeRecord>) => ({
  kind: "wrote" as const,
  record: writeRecord(...given),
});
