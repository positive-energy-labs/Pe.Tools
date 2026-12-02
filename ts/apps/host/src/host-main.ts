import { NodeRuntime } from "@effect/platform-node";
import { setRuntimeTraceSink } from "@pe/runtime/trace-port";
import { productPathNames } from "@pe/host-contracts/contracts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { hostProgram, recordingInputSelection } from "./host-program.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import { hostOwnership } from "./host-ownership.ts";
import { hostRedirectionTrust, relaunchOutOfGuard } from "./redirection-trust.ts";
import { currentReceiptExport, fatalReceipt } from "./receipt-export.ts";
import { appendConsoleLog } from "./console-log.ts";

// The installer stub and the login Run key start the installed host with no stdio anyone reads, so
// a host that dies before bind (a refused claim, a thrown binding) leaves nothing behind. Tee every
// console line to the shared log path on the installed lane; the dev lane keeps its launcher redirect.
if (hostOwnership.lane === "installed") {
  const dir = join(hostOwnership.rootPath, productPathNames.logsDirectoryName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, productPathNames.hostLogFileName);
  for (const stream of [process.stdout, process.stderr] as const) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
      try {
        // eslint-disable-next-line no-control-regex -- the logger colors its console lines
        const text = Buffer.from(chunk)
          .toString()
          .replace(/\x1b\[[0-9;]*m/g, "");
        appendConsoleLog(file, `${new Date().toISOString()} ${text}`);
      } catch (error) {
        write(`Host log append failed: ${String(error)}\n`);
        // The log is a courtesy; never let it take the host down.
      }
      return write(chunk, ...rest);
    }) as typeof stream.write;
  }
}

// Boot breadcrumb (pre-bind). The installed boot is otherwise silent until the "Listening" line, so a
// launcher-killed slow/crashed boot leaves an empty host log that could mean five different things.
// This one line — version, pid, lane — lands in the SDK service log via the launcher's redirect
// and distinguishes "never started" from "started but died before bind". Plain console.log by design.
console.log(
  `pe-host boot v${resolveHostVersion()} pid=${process.pid} lane=${process.env.PE_LANE ?? "?"}`,
);

// Windows RedirectionGuard is inherited from msiexec and blocks user junctions for every child the
// host spawns. Log it once, and on the installed lane leave a guarded start before claiming anything.
const trust = await hostRedirectionTrust();
console.log(`pe-host redirection-guard=${trust ?? "unread"}`);
if (
  hostOwnership.lane === "installed" &&
  relaunchOutOfGuard({
    trust,
    argv: process.argv,
    exe: hostOwnership.executablePath,
    marker: join(hostOwnership.rootPath, "guard-relaunch.stamp"),
  })
)
  process.exit(0);

let fatal = false;
for (const [event, code] of [
  ["uncaughtException", "process.uncaught"],
  ["unhandledRejection", "process.unhandled-rejection"],
] as const)
  process.on(event, (error: unknown) => {
    if (fatal) return;
    fatal = true;
    void fatalReceipt(currentReceiptExport(), code, error);
  });

if (hostOwnership.lane === "dev" && process.env.PE_RUNTIME_TRACE === "1")
  setRuntimeTraceSink((event) =>
    process.stdout.write("pe-runtime-trace " + JSON.stringify(event) + "\n"),
  );

// Explicit recording selects replay; source and installed launches otherwise record automatically.
// effect-edge: process-main
NodeRuntime.runMain(
  recordingInputSelection(process.argv).pipe(
    Effect.flatMap((selection) => hostProgram(undefined, undefined, selection)),
  ),
);
