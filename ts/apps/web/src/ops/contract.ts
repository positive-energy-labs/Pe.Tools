import { executionTargetSchema, opsArgs, opsData } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";

/** The one declaration of each read this route serves: the pane and the host body both take it from here. */
export const workspace = contract("ops.workspace", {
  input: opsArgs.extend({ target: executionTargetSchema }),
  data: opsData,
  uses: [],
  subject: "None",
});
