import "./ensure-source-lane.ts"; // MUST be first: sets PE_LANE=dev for source runs before load
import { dispatchBrowserWorker } from "@pe/browser/worker";
import { writeFatalEvidence } from "@pe/runtime/analytics";

if (!(await dispatchBrowserWorker()))
  void import("./host-main.ts").catch((error) => {
    writeFatalEvidence("process.unhandled-rejection", error);
    process.exit(1);
  });
