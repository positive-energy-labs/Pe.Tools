import { Frame } from "./index";

// ponytail: the build picks one frame by VITE_PE_FRAME; a runtime switch is deferred (MAP C4).
const variants = { baseline: Frame };
export const ChosenFrame =
  Object.entries(variants).find(([name]) => name === import.meta.env.VITE_PE_FRAME)?.[1] ?? Frame;
