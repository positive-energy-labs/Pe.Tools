import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

type FakeSdkCliReply =
  | string
  | { readonly stdout: string; readonly stderr?: string; readonly exitCode?: number };

export type FakeSdkCliHandler = (
  args: readonly string[],
) => FakeSdkCliReply | Promise<FakeSdkCliReply>;

interface FakeSdkRuntime {
  readonly binDir: string;
  readonly url: string;
  readonly token: string;
  readonly server: Server;
}

const handlers: FakeSdkCliHandler[] = [];
let runtimePromise: Promise<FakeSdkRuntime> | undefined;
let savedPath: string | undefined;

function createFakeDotnetScript(): string {
  return `#!${process.execPath}
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const verbArgs =
  argv[0] === "tool" && argv[1] === "run" && argv[2] === "pe-revit" && dash >= 0
    ? argv.slice(dash + 1)
    : argv;
const url = process.env.PE_TEST_FAKE_SDK_URL;
const token = process.env.PE_TEST_FAKE_SDK_TOKEN;
if (!url || !token) {
  process.stderr.write("fake dotnet: PE_TEST_FAKE_SDK_URL is not configured\\n");
  process.exit(127);
}
try {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fake-sdk-token": token },
    body: JSON.stringify({ args: verbArgs }),
  });
  const reply = await res.json();
  if (reply.stderr) process.stderr.write(reply.stderr);
  if (reply.stdout) process.stdout.write(reply.stdout);
  process.exit(typeof reply.exitCode === "number" ? reply.exitCode : 0);
} catch (error) {
  process.stderr.write(String(error) + "\\n");
  process.exit(1);
}
`;
}

function getFakeSdkRuntime(): Promise<FakeSdkRuntime> {
  runtimePromise ??= new Promise<FakeSdkRuntime>((resolve, reject) => {
    const binDir = mkdtempSync(join(tmpdir(), "pe-fake-sdk-bin-"));
    const scriptPath = join(binDir, "fake-dotnet.mjs");
    writeFileSync(scriptPath, createFakeDotnetScript(), "utf8");
    chmodSync(scriptPath, 0o755);
    if (process.platform === "win32") {
      writeFileSync(
        join(binDir, "dotnet.cmd"),
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        "utf8",
      );
    } else {
      const shimPath = join(binDir, "dotnet");
      writeFileSync(shimPath, createFakeDotnetScript(), "utf8");
      chmodSync(shimPath, 0o755);
    }
    const token = randomUUID();
    const server = createServer((req, res) => {
      if (req.headers["x-fake-sdk-token"] !== token) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        void (async () => {
          const active = handlers.at(-1);
          if (!active) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ stdout: "", stderr: "No fake SDK CLI handler active", exitCode: 1 }),
            );
            return;
          }
          try {
            const { args } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              args: string[];
            };
            const reply = await active(args);
            const normalized =
              typeof reply === "string"
                ? { stdout: reply, stderr: "", exitCode: 0 }
                : {
                    stdout: reply.stdout,
                    stderr: reply.stderr ?? "",
                    exitCode: reply.exitCode ?? 0,
                  };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(normalized));
          } catch (error) {
            const stderr = error instanceof Error ? error.message : String(error);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ stdout: "", stderr, exitCode: 1 }));
          }
        })();
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      const { port } = server.address() as AddressInfo;
      process.once("exit", () => {
        try {
          rmSync(binDir, { recursive: true, force: true });
        } catch {
          /* Best-effort cleanup on worker exit. */
        }
      });
      resolve({ binDir, url: `http://127.0.0.1:${port}/`, token, server });
    });
  });
  return runtimePromise;
}

/**
 * Install a fake `pe-revit` CLI executable on `PATH` for the duration of a test (P29-CONTRACT.md V3-A.3).
 * Production code spawns the real OS child process (`dotnet tool run pe-revit -- ...`) and reads
 * its real stdout pipe; nothing injects bytes or a reader callback into production code.
 */
export async function installFakeSdkCli(handler: FakeSdkCliHandler): Promise<() => void> {
  const rt = await getFakeSdkRuntime();
  if (handlers.length === 0) {
    savedPath = process.env.PATH;
    process.env.PATH = savedPath ? `${rt.binDir}${delimiter}${savedPath}` : rt.binDir;
    process.env.PE_TEST_FAKE_SDK_URL = rt.url;
    process.env.PE_TEST_FAKE_SDK_TOKEN = rt.token;
  }
  handlers.push(handler);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = handlers.lastIndexOf(handler);
    if (index >= 0) handlers.splice(index, 1);
    if (handlers.length === 0) {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      savedPath = undefined;
      delete process.env.PE_TEST_FAKE_SDK_URL;
      delete process.env.PE_TEST_FAKE_SDK_TOKEN;
    }
  };
}

/** Run `fn` with a fake `pe-revit` CLI executable on `PATH`, always restoring `PATH` in `finally`. */
export async function withFakeSdkCli<T>(
  handler: FakeSdkCliHandler,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await installFakeSdkCli(handler);
  try {
    return await fn();
  } finally {
    release();
  }
}
