import type { ReactNode } from "react";
import {
  compactStatus,
  type InboxGroup,
  type WriteRow,
} from "@pe/ducts-domain/duct-systems/inbox-rows";
import { Prose } from "./words.tsx";

export type RulingRow = {
  key: string;
  group: InboxGroup;
  kind: string;
  title: string;
  statusText: string;
  text: string;
  label: ReactNode;
  meta?: ReactNode;
  damage?: string | null;
  lead?: ReactNode;
  actions?: () => ReactNode;
  detail?: () => ReactNode;
};

export interface WriteVerbs {
  control: ReactNode;
  row: WriteRow;
}
export const writeRow = (write: WriteVerbs): RulingRow => ({
  key: "write",
  group: "write",
  kind: "write",
  statusText: write.row.status,
  text: `${write.row.title} ${write.row.status}`,
  label: write.row.title,
  title: write.row.title,
  meta: (
    <span className="inline-flex min-w-0 items-center gap-1.5" data-inbox-write="">
      <span>{compactStatus(write.row.status)}</span>
      {write.control}
    </span>
  ),
  detail: write.row.held
    ? () => (
        <p data-inbox-write-held="">
          <Prose text={write.row.held!} />
        </p>
      )
    : undefined,
});
