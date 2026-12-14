import type { ReactNode } from "react";
import {
  compactStatus,
  type InboxGroup,
  type WriteRow,
} from "@pe/ducts-domain/duct-systems/inbox-rows";
import { Prose } from "./words.tsx";

/** One ruling as the inbox list draws it: plain text for search, the row's parts, and its detail. */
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

/** The Write row uses the same kernel placement and ticket as the Situation. */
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
