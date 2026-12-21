import type { Address, DocumentKey, WorkKey } from "@pe/host-contracts/agent";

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
