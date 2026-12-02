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
  const args = sessionListArgv({ id });
  const envelope = replayAnswer(args, {
    result: {
      sessions: [
        {
          id,
          case: "controlled-active",
          process: {
            pid,
            processStartUtc: new Date(processStartUtcUnixMs).toISOString(),
            executable: "C:/fixture/Revit.exe",
          },
        },
      ],
      unreadableReceipts: [],
      processReadErrors: [],
    },
  });
  const script = `
    const expected = ${JSON.stringify(args)};
    if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(expected)) {
      process.exitCode = 1;
    } else {
      process.stdout.write(${JSON.stringify(envelope)});
    }
  `;
  return { cmd: process.execPath, args: ["-e", script, "--"] };
}
