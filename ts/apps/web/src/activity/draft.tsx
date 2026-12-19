/**
 * The draft pane beside the band. T2 owns this file whole (time entry drafting and its Host side);
 * this version only holds the interface the route renders. On merge take T2's file.
 */
import type { ReactNode } from "react";
import { Empty } from "@pe/ui/write";
import type { ActivityReading, ActivityWindow } from "#/work/use-activity";

export interface ActivityDraftProps {
  readonly window: ActivityWindow;
  /** The band's exact answer; never read activity a second time. */
  readonly reading: ActivityReading;
  /** The mark selected in the band, or null. */
  readonly selected: string | null;
  /** Point at evidence; the band scrolls to it. */
  readonly select: (mark: string | null) => void;
}

export function ActivityDraft(_: ActivityDraftProps): ReactNode {
  return (
    <Empty story="scope" exit="Drafting time entries is not part of this build.">
      No drafts.
    </Empty>
  );
}
