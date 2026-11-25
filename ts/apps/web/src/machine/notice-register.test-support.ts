import type { RegisterRow } from "@pe/agent-contracts";
import { createShellState } from "../../../host/src/shell-state.ts";

export function noticeRegister() {
  const shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [], fields: {} },
      delivered: {},
      seen: {},
      selected: null,
      lineage: {},
    },
    persist() {},
  });
  return {
    ...shell,
    publish: (rows: RegisterRow[], tray: boolean, looking: string[] = []) =>
      shell.project([], { rows, directory: [], delivery: { tray, looking } }),
  };
}
