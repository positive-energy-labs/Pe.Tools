import type { RegisterRow } from "@pe/agent-contracts";
import { createShellState } from "../../../host/src/shell-state.ts";
import type { ChatReplyView } from "../../../host/src/replies.ts";

export function noticeRegister() {
  const shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [] },
      seen: {},
      replies: {},
      since: 0,
      selected: null,
      lineage: {},
    },
    persist() {},
  });
  return {
    ...shell,
    publish: (
      rows: RegisterRow[],
      tray: boolean,
      looking: string[] = [],
      chats?: ChatReplyView[],
    ) =>
      shell.project({
        rows,
        directory: [],
        delivery: { tray, looking },
        ...(chats ? { chats } : {}),
      }),
  };
}
