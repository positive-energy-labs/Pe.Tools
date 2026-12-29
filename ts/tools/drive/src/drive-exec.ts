import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { loadRun } from "./env.ts";
import { Failed, LOOK_EVERY } from "./fleet.ts";
import { rawHttp, type HttpResponse } from "./host.ts";
import { ownDocument, ownSessions, sdkCall, type HostSessionRow } from "./sdk-cli.ts";
import type { DocumentRow, StepRecord } from "./drive.ts";

export interface DriveExecContext {
  readonly run: string;
  readonly root: string;
  readonly evidence: string;
  readonly checkout: string;
  readonly steps: readonly StepRecord[];
  last: unknown;
  opened(): Record<string, unknown>;
  activeSessionId(): string;
  environment(): NodeJS.ProcessEnv;
  path(name: string, suffix: string, stepNum?: number): string;
  keep(name: string, value: unknown, numbered?: boolean): string;
  step<T>(name: string, fn: (row: StepRecord) => Promise<T> | T): Promise<T>;
  until<T>(
    name: string,
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec?: number,
  ): Promise<T>;
  poll<T>(
    probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    limitSec: number,
    showing?: () => unknown,
    why?: () => string,
  ): Promise<T>;
  stopAtDialog(): Promise<void>;
}

export async function driveDialog(ctx: DriveExecContext): Promise<Record<string, unknown> | null> {
  if (!ctx.opened().ready || loadRun(ctx.run, ctx.checkout).hostOnly) return null;
  const params = new URLSearchParams({
    read: "dialogs",
    session: JSON.stringify({ id: ctx.activeSessionId() }),
  });
  try {
    const answer = await driveRequest(
      ctx,
      "GET",
      `/instances/readings?${params.toString()}`,
      undefined,
      {
        limit: LOOK_EVERY,
      },
    );
    const dialogs = (answer.body as { dialogs?: unknown } | null)?.dialogs;
    if (!Array.isArray(dialogs)) return null;
    return (
      dialogs.find((w): w is Record<string, unknown> =>
        Boolean(w && typeof w === "object" && (w as { isModal?: unknown }).isModal),
      ) ?? null
    );
  } catch {
    return null;
  }
}

export async function driveInstallExamplePod(ctx: DriveExecContext, name: string): Promise<void> {
  await ctx.step(`put this checkout's ${name} Pod in the run's home`, () => {
    const state = loadRun(ctx.run, ctx.checkout);
    if (!state.productHomeIsolated) throw new Failed("installExamplePod requires an isolated home");
    const pod = join(state.home, "Pods", name);
    if (existsSync(pod)) rmSync(pod, { recursive: true, force: true });
    const src = join(ctx.checkout, "examples", "pods", name);
    cpSync(src, pod, {
      recursive: true,
      filter: (p) => {
        const b = basename(p);
        return b !== "obj" && b !== "bin" && !(dirname(p) === src && b === "output");
      },
    });
  });
}

export async function driveSdkCli(
  ctx: DriveExecContext,
  name: string,
  args: readonly string[],
  opts?: { refused?: string },
): Promise<unknown> {
  return await ctx.step(name, (row) => {
    const answerName = basename(ctx.path(row.name, ""));
    const [code, payload] = sdkCall(ctx.run, answerName, args, ctx.checkout);
    row.evidence = join(ctx.evidence, `${answerName}.json`);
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
        ctx.last = payload;
        return payload;
      }
      throw new Failed(`pe-revit failed: ${msg}`, `pe-revit ${args.join(" ")}`, textOf(payload));
    }
    if (opts?.refused) {
      throw new Failed(
        `it succeeded, expected a refusal that says ${JSON.stringify(opts.refused)}`,
        "",
        textOf(payload),
      );
    }
    ctx.last =
      rec && "result" in rec && rec.result && typeof rec.result === "object" ? rec.result : payload;
    return ctx.last;
  });
}

export const textOf = (v: unknown): string =>
  typeof v === "string" ? v : JSON.stringify(v, null, 2);

export function extractReason(body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error?: unknown }).error;
    if (err && typeof err === "object" && "code" in err && "message" in err) {
      const rec = err as { code?: unknown; message?: unknown };
      return `${String(rec.code)}: ${String(rec.message)}`;
    }
    if (err !== undefined && err !== null) return String(err);
  }
  return textOf(body);
}

export async function runDriveCommand(
  ctx: DriveExecContext,
  name: string,
  argv: readonly string[],
  opts?: { limit?: number; cwd?: string; env?: NodeJS.ProcessEnv; codes?: readonly number[] },
): Promise<string> {
  return await ctx.step(name, async (row) => {
    const limitSec = opts?.limit ?? 600;
    const codes = opts?.codes ?? [0];
    const outPath = ctx.path(row.name, ".out");
    const errPath = ctx.path(row.name, ".err");
    const did = argv.join(" ");
    row.evidence = outPath;
    row.argv = [...argv];
    const outFd = openSync(outPath, "w");
    const errFd = openSync(errPath, "w");
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts?.cwd ?? ctx.checkout,
      env: { ...ctx.environment(), ...(opts?.env ?? {}) },
      stdio: ["ignore", outFd, errFd],
      shell: process.platform === "win32" && (argv[0] === "pnpm" || argv[0] === "npm"),
    });
    closeSync(outFd);
    closeSync(errFd);
    const deadline = Date.now() + limitSec * 1000;
    const exitCode = await new Promise<number>((resolveCode, rejectCode) => {
      let done = false;
      const endWith = (err?: unknown, code?: number) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        if (err) {
          child.kill();
          rejectCode(err);
        } else {
          resolveCode(code ?? 1);
        }
      };
      const timer = setInterval(() => {
        if (Date.now() >= deadline) {
          endWith(
            new Failed(
              `stopped at its limit of ${limitSec.toFixed(0)} s`,
              did,
              `${readFileSync(outPath, "utf8")}\n${readFileSync(errPath, "utf8")}`,
            ),
          );
          return;
        }
        void ctx.stopAtDialog().catch((err) => endWith(err));
      }, 1000);
      child.once("error", (err) => endWith(new Failed(`${argv[0]} failed: ${err.message}`, did)));
      child.once("close", (code) => endWith(undefined, code ?? 1));
    });
    row.exit = exitCode;
    if (!codes.includes(exitCode)) {
      throw new Failed(
        `exit ${exitCode}`,
        did,
        `${readFileSync(outPath, "utf8")}\n${readFileSync(errPath, "utf8")}`,
      );
    }
    return readFileSync(outPath, "utf8").replace(/^\uFEFF/, "");
  });
}

export async function driveRequest(
  ctx: DriveExecContext,
  method: string,
  reqPath: string,
  body?: unknown,
  opts?: { doc?: DocumentRow; limit?: number; who?: string },
): Promise<HttpResponse> {
  try {
    const headers = opts?.doc
      ? { "x-pe-document-key": encodeURIComponent(opts.doc.key) }
      : undefined;
    return await rawHttp(
      loadRun(ctx.run, ctx.checkout),
      opts?.who ?? "cli",
      method,
      reqPath,
      body,
      { timeoutSec: opts?.limit ?? 300, headers },
    );
  } catch (error) {
    const logPath = join(ctx.root, "host.log");
    throw new Failed(
      `the Host did not answer: ${String(error)}`,
      `${method} ${reqPath}`,
      existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    );
  }
}

export async function driveHttp<T = unknown>(
  ctx: DriveExecContext,
  name: string,
  method: string,
  reqPath: string,
  body?: unknown,
  opts?: { status?: number; doc?: DocumentRow; limit?: number },
): Promise<T> {
  const expected = opts?.status ?? 200;
  return await ctx.step(name, async (row) => {
    const answer = await driveRequest(ctx, method, reqPath, body, opts);
    row.evidence = ctx.keep(name, { request: [method, reqPath, body], ...answer });
    if (answer.status !== expected) {
      throw new Failed(
        `HTTP ${String(answer.status)}, expected ${expected}: ${extractReason(answer.body)}`,
        `${method} ${reqPath}`,
        textOf(answer.body),
      );
    }
    row.refused = expected >= 400;
    ctx.last = answer.body;
    return answer.body as T;
  });
}

export async function driveValue<T = unknown>(
  ctx: DriveExecContext,
  name: string,
  read: string,
  doc: DocumentRow,
  args: Record<string, unknown> = {},
  limitSec = 900,
): Promise<T> {
  const body = { read, args: { target: doc.key, ...args } };
  const result = await ctx.until<{ value: T }>(
    name,
    async () => {
      const answer = await driveRequest(ctx, "POST", "/pe/reads/value", body, { limit: limitSec });
      ctx.keep(name, { request: body, ...answer });
      if (answer.status === 409 && JSON.stringify(answer.body).includes("read.refresh-needed")) {
        return null;
      }
      if (answer.status !== 200) {
        throw new Failed(
          `HTTP ${String(answer.status)}: ${extractReason(answer.body)}`,
          "",
          textOf(answer.body),
        );
      }
      return answer.body as { value: T };
    },
    limitSec,
  );
  return result.value;
}

export async function driveSessions(ctx: DriveExecContext): Promise<HostSessionRow[]> {
  const answer = await driveRequest(ctx, "POST", "/call", {
    key: "bridge.sessions.list",
    request: {},
  });
  if (answer.status !== 200) {
    throw new Failed(
      `HTTP ${String(answer.status)} from bridge.sessions.list`,
      "",
      textOf(answer.body),
    );
  }
  return (answer.body as { sessions?: HostSessionRow[] })?.sessions ?? [];
}

export async function driveDocument(
  ctx: DriveExecContext,
  name?: string,
  limitSec = 120,
): Promise<DocumentRow> {
  const wanted = basename(name ?? loadRun(ctx.run, ctx.checkout).docs[0] ?? "").toLowerCase();
  const names = new Set([wanted, `${basename(wanted, extname(wanted))}_detached`]);
  let listed: string[] = [];
  let why = "";
  return await ctx.step(`document ${wanted}`, async (row) => {
    const found = await ctx.poll(
      async () => {
        const all = await driveSessions(ctx);
        listed = ownSessions(all, ctx.run, undefined, ctx.checkout).flatMap((r) =>
          (r.openDocuments ?? []).map((d) => d.title),
        );
        const [doc, reason] = ownDocument(
          all,
          ctx.run,
          names,
          (name ?? "").toLowerCase(),
          undefined,
          ctx.checkout,
        );
        why = reason;
        return doc;
      },
      limitSec,
      () => ({ wanted, listed }),
      () => why,
    );
    row.evidence = ctx.keep("document", found);
    ctx.last = { ...found, target: { kind: "document", key: found.key, fence: found.fence } };
    return ctx.last as DocumentRow;
  });
}

export async function driveFollow(
  ctx: DriveExecContext,
  command: string,
  input: Record<string, unknown>,
  target?: DocumentRow | Record<string, unknown>,
  limitSec = 600,
): Promise<[Record<string, unknown>, Record<string, unknown>]> {
  const resolvedTarget =
    target && "target" in target && target.target ? target.target : (target ?? { kind: "host" });
  const admission = { id: randomUUID(), key: command, target: resolvedTarget, input };
  const answer = await driveRequest(ctx, "POST", "/actions", admission);
  let receipt: Record<string, unknown> =
    answer.status === 200 || answer.status === 202
      ? (answer.body as Record<string, unknown>)
      : { state: "refused", ...answer };
  const deadline = Date.now() + limitSec * 1000;
  while (receipt.state === "running" && Date.now() < deadline) {
    const rows = (await driveRequest(ctx, "GET", `/actions?id=${admission.id}&wait=10000`))
      .body as Record<string, unknown>[];
    if (Array.isArray(rows) && rows[0]) receipt = rows[0];
    if (receipt.state === "running") await ctx.stopAtDialog();
  }
  return [admission, receipt];
}

export async function driveAct<T = Record<string, unknown>>(
  ctx: DriveExecContext,
  name: string,
  command: string,
  input: Record<string, unknown>,
  target?: DocumentRow | Record<string, unknown>,
  opts?: { refused?: string; known?: Record<string, string>; limit?: number },
): Promise<T> {
  const limitSec = opts?.limit ?? 600;
  return await ctx.step(name, async (row) => {
    const [admission, receipt] = await driveFollow(ctx, command, input, target, limitSec);
    row.evidence = ctx.keep(name, { admission, receipt });
    const state = String(receipt.state ?? "");
    const why = extractReason("body" in receipt ? receipt.body : receipt);
    const ends =
      command === "scripting.execute" ? ["refused", "failed", "incomplete"] : ["refused", "failed"];
    row.refused =
      opts?.refused !== undefined &&
      ends.includes(state) &&
      why.toLowerCase().includes(opts.refused.toLowerCase());
    const fault = Object.entries(opts?.known ?? {}).find(
      ([, text]) => ends.includes(state) && why.toLowerCase().includes(text.toLowerCase()),
    )?.[0];
    if (fault) {
      row.known = fault;
    } else if (!(row.refused || (opts?.refused === undefined && state === "succeeded"))) {
      const exp =
        opts?.refused === undefined
          ? "expected it to succeed"
          : `expected a refusal that says ${JSON.stringify(opts.refused)}`;
      throw new Failed(
        state === "running"
          ? `${command} is still running after ${limitSec.toFixed(0)} s`
          : `${command} ${state}, ${exp}: ${why}`,
        `POST /actions ${command}`,
        textOf(receipt),
      );
    }
    ctx.last = receipt;
    return receipt as T;
  });
}

export async function driveScript<T = Record<string, unknown>>(
  ctx: DriveExecContext,
  name: string,
  source: string,
  doc: DocumentRow,
  opts?: { input?: Record<string, unknown>; rollback?: boolean; limit?: number },
): Promise<T> {
  const limitSec = opts?.limit ?? 600;
  const file = ctx.path(name, ".cs", ctx.steps.length + 1);
  writeFileSync(file, source, "utf8");
  const receipt = await driveAct<{ result: { data: T } }>(
    ctx,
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
  ctx.last = receipt.result?.data;
  return receipt.result?.data;
}
