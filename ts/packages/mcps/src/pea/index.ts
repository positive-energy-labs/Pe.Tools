import { find, run, look, peFeedback } from "./tools.ts";
export { PeaCliCommands, assertKnownCliOptions } from "./PeaCliCommands.ts";
export const peaProductTools = { find, run, look, pe_feedback: peFeedback };
export const peaToolLabels: Readonly<Record<keyof typeof peaProductTools, string>> = {
  find: "Find a capability",
  run: "Run code",
  look: "Look at evidence",
  pe_feedback: "Report a tooling defect",
};
