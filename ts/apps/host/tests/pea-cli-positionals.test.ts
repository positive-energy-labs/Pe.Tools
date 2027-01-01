import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, jsonReply } from "./action-host.ts";

const execFileAsync = promisify(execFile);
const PEA_MAIN = resolve(import.meta.dirname, "../../pea/src/main.ts");

async function runPea(args: string[], env: NodeJS.ProcessEnv) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [PEA_MAIN, ...args], {
      env,
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

test("pea CLI strips its subcommand name before reading positionals on find, run, and cancel", async () => {
  const seenCancelPaths: string[] = [];
  const host = await bootHost({
    onRequest: (req, _res, proceed) => {
      if (req.method === "POST" && req.url?.startsWith("/runs/") && req.url.endsWith("/cancel"))
        seenCancelPaths.push(req.url);
      proceed();
      return true;
    },
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  onTestFinished(() => host.close());

  const caller = mintContext({ kind: "human", via: "cli" });
  onTestFinished(() => retireContext(caller));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PE_HOST_RUNTIME_ROOT: host.stateDir,
    PE_TOOLS_PRODUCT_HOME: host.userHome,
    [HOST_CONTEXT_VARIABLE]: reveal(caller),
  };

  const overview = await runPea(["find", "--json"], env);
  expect(overview.code, overview.stderr).toBe(0);
  const overviewJson = JSON.parse(overview.stdout);
  expect(overviewJson).toMatchObject({
    machine: expect.any(Object),
    map: expect.stringContaining("revit.sessions"),
    commit: expect.any(String),
  });
  expect(overviewJson).not.toHaveProperty("builtins");

  const search = await runPea(["find", "--json", "list", "sessions"], env);
  expect(search.code, search.stderr).toBe(0);
  const searchJson = JSON.parse(search.stdout) as { builtins: Array<{ id: string }> };
  expect(searchJson.builtins.map((row) => row.id)).toContain(
    "ts:@positive-energy/sdk-client#RevitAgentClient.listSessions",
  );

  const noMatch = await runPea(["find", "--json", "zzznohitone", "zzznohittwo"], env);
  expect(noMatch.code, noMatch.stderr).toBe(0);
  expect(JSON.parse(noMatch.stdout)).toMatchObject({ builtins: [], pods: [] });

  const scriptFile = join(host.isolatedRoot, "hello.ts");
  writeFileSync(scriptFile, "export default () => ({ ok: 42 });\n");
  const ran = await runPea(["run", "--json", scriptFile], env);
  expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
  expect(JSON.parse(ran.stdout)).toMatchObject({
    status: "succeeded",
    result: { ok: 42 },
  });

  const twoFiles = await runPea(["run", "--json", scriptFile, scriptFile], env);
  expect(twoFiles.code).not.toBe(0);
  expect(twoFiles.stderr).toContain("Choose one file or --source");

  const cancelled = await runPea(["cancel", "--json", "run-w54-probe"], env);
  expect(seenCancelPaths).toEqual(["/runs/run-w54-probe/cancel"]);
  expect(cancelled.stderr).not.toContain("pea cancel <runId>");

  const twoCancels = await runPea(["cancel", "--json", "run-w54-probe", "extra"], env);
  expect(twoCancels.code).not.toBe(0);
  expect(twoCancels.stderr).toContain("pea cancel <runId>");
}, 60_000);
