import type { Address, DocumentKey, WorkKey } from "@pe/host-contracts/agent";

/** Remembered context never participates in resolution, native consent, or turn targeting. */
export type ThreadWorkContext = {
  documents: {
    id: string;
    name: string | null;
    address: Address | null;
    key: DocumentKey;
  }[];
  works: {
    key: WorkKey;
    documentId: string | null;
  }[];
};
