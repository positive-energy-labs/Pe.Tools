import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import {
  ownDocument,
  ownSessions,
  rawHttp,
  sdkCall,
  type HostSessionRow,
  type HttpResponse,
} from "./clients.ts";
import { loadRun } from "./env.ts";
import { Failed } from "./fleet.ts";
import type { DocumentRow, Drive } from "./drive.ts";

export const textOf = (v: unknown): string =>
  typeof v === "string" ? v : JSON.stringify(v, null, 2);

function extractReason(body: unknown): string {
  const err =
    body && typeof body === "object" && "error" in body
      ? (body as { error?: unknown }).error
      : undefined;
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    return `${String((err as { code?: unknown }).code)}: ${String((err as { message?: unknown }).message)}`;
  }
  return err != null ? String(err) : textOf(body);
}

export function driveSdkCli(
  d: Drive,
  name: string,
  args: readonly string[],
  opts?: { refused?: string },
): Promise<unknown> {
  return d.step(name, async (row) => {
    const answerName = basename(d.path(row.name, ""));
    const [code, payload] = await sdkCall(d.run, answerName, args, d.checkout);
    row.evidence = join(d.evidence, `${answerName}.json`);
    const rec =
      payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
    const failed =
      rec?.ok === false ||
      ["Failed", "Rejected", "Cancelled", "TimedOut"].includes(String(rec?.verdict ?? "")) ||
      (typeof rec?.exitCode === "number" && rec.exitCode !== 0) ||
      code !== 0;
    if (failed) {
      const msg = extractReason(payload);
      if (opts?.refused && msg.toLowerCase().includes(opts.refused.toLowerCase())) {
        row.refused = true;
        return (d.last = payload);
      }
      throw new Failed(`pe-revit failed: ${msg}`, `pe-revit ${args.join(" ")}`, textOf(payload));
    }
    if (opts?.refused)
      throw new Failed(
        `expected refusal saying ${JSON.stringify(opts.refused)}`,
        "",
        textOf(payload),
      );
    return (d.last =
      rec && "result" in rec && rec.result && typeof rec.result === "object"
        ? rec.result
        : payload);
  });
}

export async function driveValue<T = unknown>(
  d: Drive,
  name: string,
  read: string,
  doc: DocumentRow,
  args: Record<string, unknown> = {},
  limitSec = 900,
): Promise<T> {
  const body = { read, args: { target: doc.key, ...args } };
  const res = await d.until<{ value: T }>(
    name,
    async () => {
      const ans = await d.request("POST", "/pe/reads/value", body, { limit: limitSec });
      d.keep(name, { request: body, ...ans });
      if (ans.status === 409 && JSON.stringify(ans.body).includes("read.refresh-needed"))
        return null;
      if (ans.status !== 200)
        throw new Failed(
          `HTTP ${String(ans.status)}: ${extractReason(ans.body)}`,
          "",
          textOf(ans.body),
        );
      return ans.body as { value: T };
    },
    limitSec,
  );
  return res.value;
}

export function driveDocument(d: Drive, name?: string, limitSec = 120): Promise<DocumentRow> {
  const wanted = basename(name ?? loadRun(d.run, d.checkout).docs[0] ?? "").toLowerCase();
  const names = new Set([wanted, `${basename(wanted, extname(wanted))}_detached`]);
  let listed: string[] = [];
  let why = "";
  return d.step(`document ${wanted}`, async (row) => {
    const found = await d.poll(
      async () => {
        const all = await d.sessions();
        listed = ownSessions(all, d.run, undefined, d.checkout).flatMap((r) =>
          (r.openDocuments ?? []).map((x) => x.title),
        );
        const [doc, reason] = ownDocument(
          all,
          d.run,
          names,
          (name ?? "").toLowerCase(),
          undefined,
          d.checkout,
        );
        why = reason;
        return doc;
      },
      limitSec,
      () => ({ wanted, listed }),
      () => why,
    );
    row.evidence = d.keep("document", found);
    d.last = { ...found, target: { kind: "document", key: found.key, fence: found.fence } };
    return d.last as DocumentRow;
  });
}

export async function driveFollow(
  d: Drive,
  command: string,
  input: Record<string, unknown>,
  target?: DocumentRow | Record<string, unknown>,
  limitSec = 600,
): Promise<[Record<string, unknown>, Record<string, unknown>]> {
  const admission = {
    id: randomUUID(),
    key: command,
    target:
      target && "target" in target && target.target ? target.target : (target ?? { kind: "host" }),
    input,
  };
  const ans = await d.request("POST", "/actions", admission);
  let receipt: Record<string, unknown> =
    ans.status === 200 || ans.status === 202
      ? (ans.body as Record<string, unknown>)
      : { state: "refused", ...ans };
  const deadline = Date.now() + limitSec * 1000;
  while (receipt.state === "running" && Date.now() < deadline) {
    const rows = (await d.request("GET", `/actions?id=${admission.id}&wait=10000`)).body as Record<
      string,
      unknown
    >[];
    if (Array.isArray(rows) && rows[0]) receipt = rows[0];
    if (receipt.state === "running") await d.stopAtDialog();
  }
  return [admission, receipt];
}

export function driveAct<T = Record<string, unknown>>(
  d: Drive,
  name: string,
  command: string,
  input: Record<string, unknown>,
  target?: DocumentRow | Record<string, unknown>,
  opts?: { refused?: string; known?: Record<string, string>; limit?: number },
): Promise<T> {
  return d.step(name, async (row) => {
    const limitSec = opts?.limit ?? 600;
    const [admission, receipt] = await driveFollow(d, command, input, target, limitSec);
    row.evidence = d.keep(name, { admission, receipt });
    const state = String(receipt.state ?? "");
    const why = extractReason("body" in receipt ? receipt.body : receipt);
    const ends =
      command === "scripting.execute" ? ["refused", "failed", "incomplete"] : ["refused", "failed"];
    row.refused =
      opts?.refused !== undefined &&
      ends.includes(state) &&
      why.toLowerCase().includes(opts.refused.toLowerCase());
    const fault = Object.entries(opts?.known ?? {}).find(
      ([, t]) => ends.includes(state) && why.toLowerCase().includes(t.toLowerCase()),
    )?.[0];
    if (fault) row.known = fault;
    else if (!(row.refused || (opts?.refused === undefined && state === "succeeded"))) {
      throw new Failed(
        state === "running"
          ? `${command} still running after ${limitSec.toFixed(0)} s`
          : `${command} ${state}: ${why}`,
        `POST /actions ${command}`,
        textOf(receipt),
      );
    }
    d.last = receipt;
    return receipt as T;
  });
}

export async function driveScript<T = Record<string, unknown>>(
  d: Drive,
  name: string,
  source: string,
  doc: DocumentRow,
  opts?: { input?: Record<string, unknown>; rollback?: boolean; limit?: number },
): Promise<T> {
  const limitSec = opts?.limit ?? 600;
  const file = d.path(name, ".cs", d.steps.length + 1);
  writeFileSync(file, source, "utf8");
  const receipt = await driveAct<{ result: { data: T } }>(
    d,
    name,
    "scripting.execute",
    {
      workspaceKey: "default",
      scriptContent: source,
      sourceName: basename(file),
      timeoutSeconds: Math.trunc(limitSec),
      rollback: opts?.rollback ?? false,
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
    },
    doc,
    { limit: limitSec + 30 },
  );
  return (d.last = receipt.result?.data);
}

export async function driveRequest(
  d: Drive,
  method: string,
  reqPath: string,
  body?: unknown,
  opts?: { doc?: DocumentRow; limit?: number; who?: string },
): Promise<HttpResponse> {
  try {
    return await rawHttp(loadRun(d.run, d.checkout), opts?.who ?? "cli", method, reqPath, body, {
      timeoutSec: opts?.limit ?? 300,
      headers: opts?.doc ? { "x-pe-document-key": encodeURIComponent(opts.doc.key) } : undefined,
    });
  } catch (error) {
    const logPath = join(d.root, "host.log");
    throw new Failed(
      `the Host did not answer: ${String(error)}`,
      `${method} ${reqPath}`,
      existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    );
  }
}

export function driveHttp<T = unknown>(
  d: Drive,
  name: string,
  method: string,
  reqPath: string,
  body?: unknown,
  opts?: { status?: number; doc?: DocumentRow; limit?: number },
): Promise<T> {
  return d.step(name, async (row) => {
    const expected = opts?.status ?? 200;
    const answer = await driveRequest(d, method, reqPath, body, opts);
    row.evidence = d.keep(name, { request: [method, reqPath, body], ...answer });
    if (answer.status !== expected) {
      throw new Failed(
        `HTTP ${String(answer.status)}, expected ${expected}: ${extractReason(answer.body)}`,
        `${method} ${reqPath}`,
        textOf(answer.body),
      );
    }
    row.refused = expected >= 400;
    d.last = answer.body;
    return answer.body as T;
  });
}

export async function driveSessions(d: Drive): Promise<HostSessionRow[]> {
  const ans = await driveRequest(d, "POST", "/call", { key: "bridge.sessions.list", request: {} });
  if (ans.status !== 200) {
    throw new Failed(`HTTP ${String(ans.status)} from bridge.sessions.list`, "", textOf(ans.body));
  }
  return (ans.body as { sessions?: HostSessionRow[] })?.sessions ?? [];
}

export function runChildCommand(
  d: Drive,
  name: string,
  argv: readonly string[],
  opts?: { limit?: number; cwd?: string; env?: NodeJS.ProcessEnv; codes?: readonly number[] },
): Promise<string> {
  return d.step(name, async (row) => {
    const limitSec = opts?.limit ?? 600;
    const codes = opts?.codes ?? [0];
    const [outPath, errPath] = [d.path(row.name, ".out"), d.path(row.name, ".err")];
    row.evidence = outPath;
    row.argv = [...argv];
    const [outFd, errFd] = [openSync(outPath, "w"), openSync(errPath, "w")];
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts?.cwd ?? d.checkout,
      env: { ...d.environment(), ...(opts?.env ?? {}) },
      stdio: ["ignore", outFd, errFd],
      shell: process.platform === "win32" && (argv[0] === "pnpm" || argv[0] === "npm"),
    });
    closeSync(outFd);
    closeSync(errFd);
    const deadline = Date.now() + limitSec * 1000;
    const exitCode = await new Promise<number>((resolveCode, rejectCode) => {
      let done = false;
      const end = (err?: unknown, code?: number) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        if (err) {
          child.kill();
          rejectCode(err);
        } else resolveCode(code ?? 1);
      };
      const timer = setInterval(() => {
        if (Date.now() >= deadline) {
          end(
            new Failed(
              `stopped at ${limitSec.toFixed(0)} s`,
              argv.join(" "),
              `${readFileSync(outPath, "utf8")}\n${readFileSync(errPath, "utf8")}`,
            ),
          );
        } else void d.stopAtDialog().catch((err) => end(err));
      }, 1000);
      child.once("error", (err) =>
        end(new Failed(`${argv[0]} failed: ${err.message}`, argv.join(" "))),
      );
      child.once("close", (code) => end(undefined, code ?? 1));
    });
    row.exit = exitCode;
    if (!codes.includes(exitCode)) {
      throw new Failed(
        `exit ${exitCode}`,
        argv.join(" "),
        `${readFileSync(outPath, "utf8")}\n${readFileSync(errPath, "utf8")}`,
      );
    }
    return readFileSync(outPath, "utf8").replace(/^\uFEFF/, "");
  });
}
