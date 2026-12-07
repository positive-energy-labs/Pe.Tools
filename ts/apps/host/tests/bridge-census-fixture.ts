import { sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { replayAnswer } from "./sdk-replay.ts";

export const bridgeCensusIdentity = {
  sdkSessionId: "fixture-bridge",
  processId: 42,
  processStartUtcUnixMs: 1000,
};

/** Supply the isolated host's SDK census through a Node child. No SDK or Revit is launched. */
export function bridgeCensusLauncher() {
  const { sdkSessionId: id, processId: pid, processStartUtcUnixMs } = bridgeCensusIdentity;
  const byId = sessionListArgv({ id });
  const all = sessionListArgv({ all: true });
  const session = {
    id,
    case: "controlled-active",
    year: 2026,
    bridge: { bridge: "ready" },
    process: {
      pid,
      processStartUtc: new Date(processStartUtcUnixMs).toISOString(),
      executable: "C:/fixture/Revit.exe",
    },
  };
  const envelopeById = replayAnswer(byId, {
    result: { sessions: [session], unreadableReceipts: [], processReadErrors: [] },
  });
  const envelopeAll = replayAnswer(all, {
    result: { sessions: [session], unreadableReceipts: [], processReadErrors: [] },
  });
  const script = `
    const argv = JSON.stringify(process.argv.slice(1));
    if (argv === ${JSON.stringify(JSON.stringify(byId))}) {
      process.stdout.write(${JSON.stringify(envelopeById)});
    } else if (argv === ${JSON.stringify(JSON.stringify(all))}) {
      process.stdout.write(${JSON.stringify(envelopeAll)});
    } else {
      process.exitCode = 1;
    }
  `;
  return { cmd: process.execPath, args: ["-e", script, "--"] };
}
