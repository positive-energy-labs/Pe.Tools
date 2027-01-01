import { KEPT_HOSTS } from "@pe/host/scripts/host-instance.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type TestContext } from "vite-plus/test";
import { checkout } from "./prepare.ts";

export type Outcome =
  | "passed"
  | "assertion-failed"
  | "probe-error"
  | "infrastructure-error"
  | "deferred"
  | "cancelled";

export type RevitMatch = "reused" | "reloaded" | "started-fresh";

export interface ProofResult {
  outcome: Outcome;
  cleanup: "clean" | "failed";
  evidence: string;
  revit?: RevitMatch;
  setupSeconds: number;
  proofSeconds: number;
  error?: string;
  cleanupError?: string;
}

export class ProofError extends Error {
  readonly outcome: Outcome;
  constructor(outcome: Outcome, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProofError";
    this.outcome = outcome;
  }
}

export interface Scope {
  readonly signal: AbortSignal;
  readonly evidence: string;
  cleanup(what: string, run: () => unknown): void;
  check(run: () => void): void;
  watch(look: () => Promise<void>): void;
  revit(state: RevitMatch): void;
}

const CLOSE_BEFORE_LIMIT_MS = 120_000;
const roundSeconds = (ms: number) => Math.round(ms / 10) / 100;

const told = (error: unknown): string =>
  error instanceof Error
    ? [error.message, ...(error.cause === undefined ? [] : [told(error.cause)])].join("\n")
    : String(error);

function outcomeOf(error: unknown, running: boolean): Outcome {
  if (error instanceof ProofError) return error.outcome;
  if (!running) return "infrastructure-error";
  return error instanceof Error && error.name === "AssertionError"
    ? "assertion-failed"
    : "probe-error";
}

function evidenceFolder(name: string) {
  const slug = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const at = new Date().toISOString().replaceAll(/\D/g, "").slice(0, 17);
  const folder = join(checkout, ".artifacts", "proofs", `${slug.slice(0, 60)}-${at}`);
  mkdirSync(folder, { recursive: true });
  return folder;
}

export const prove =
  <P>(prepare: (scope: Scope) => Promise<P>, fn: (proof: P) => Promise<void>) =>
  async ({ task, signal: stopped, onTestFinished }: TestContext): Promise<void> => {
    const result: ProofResult = {
      outcome: "cancelled",
      cleanup: "clean",
      evidence: evidenceFolder(task.name),
      setupSeconds: 0,
      proofSeconds: 0,
    };
    Object.assign(task.meta, { proof: result });
    const limit = Number(process.env.JOB_ENDS) * 1000 - CLOSE_BEFORE_LIMIT_MS - Date.now();
    const over = new AbortController();
    const signal = AbortSignal.any([stopped, over.signal]);
    if (Number.isFinite(limit))
      void delay(Math.max(0, limit), undefined, { ref: false, signal: stopped }).then(
        () => over.abort(new ProofError("cancelled", "The job reached its time limit.")),
        () => {},
      );
    let running = false;
    const cleanups: [string, () => unknown][] = [];
    const checks: (() => void)[] = [];
    const looks: (() => Promise<void>)[] = [];
    const ended = new AbortController();
    const work = { current: Promise.resolve() as Promise<unknown> };

    onTestFinished(async () => {
      const patience = delay(running ? 5_000 : 200_000, undefined, { ref: false });
      await Promise.race([work.current.catch(() => {}), patience]);
      const failed: string[] = [];
      for (const [what, run] of cleanups.reverse())
        try {
          await run();
        } catch (error) {
          failed.push(`${what}: ${told(error)}`);
        }
      if (!failed.length) {
        if (result.outcome === "passed" && task.result?.state !== "fail")
          rmSync(join(result.evidence, KEPT_HOSTS), {
            recursive: true,
            force: true,
            maxRetries: 10,
          });
        return;
      }
      result.cleanup = "failed";
      result.cleanupError = failed.join("\n");
      throw Error(`Cleanup failed. ${result.cleanupError}`);
    });

    const aborted = new Promise<never>((_, reject) => {
      const stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    aborted.catch(() => {});
    const step = <T>(run: () => Promise<T>) => {
      const started = signal.aborted ? aborted : run();
      work.current = started;
      return Promise.race([started, aborted]);
    };

    try {
      const setupStarted = performance.now();
      let proof: P;
      try {
        proof = await step(() =>
          prepare({
            signal,
            evidence: result.evidence,
            cleanup: (what, run) => void cleanups.push([what, run]),
            check: (run) => void checks.push(run),
            watch: (look) => void looks.push(look),
            revit: (state) => {
              result.revit = state;
            },
          }),
        );
      } finally {
        result.setupSeconds = roundSeconds(performance.now() - setupStarted);
      }
      running = true;
      const proofStarted = performance.now();
      try {
        const before = expect.getState().assertionCalls;
        const lookAround = () => Promise.all(looks.map((look) => look()));
        const watching = async (): Promise<never> => {
          for (;;) {
            await delay(2_000, undefined, { signal: ended.signal });
            await lookAround();
          }
        };
        await Promise.race([step(() => fn(proof)), watching()]).catch(async (error) => {
          if (!signal.aborted && !(error instanceof ProofError)) await lookAround();
          throw error;
        });
        if (expect.getState().assertionCalls === before)
          throw new ProofError(
            "probe-error",
            "This proof never called expect, so it proves nothing.",
          );
        for (const check of checks) check();
        result.outcome = "passed";
      } finally {
        result.proofSeconds = roundSeconds(performance.now() - proofStarted);
      }
    } catch (error) {
      result.outcome =
        signal.aborted && !(error instanceof ProofError) ? "cancelled" : outcomeOf(error, running);
      result.error = told(error);
      throw error;
    } finally {
      ended.abort();
      const failures = task.result?.errors;
      if (failures?.length) {
        if (result.outcome === "passed" || result.outcome === "deferred")
          result.outcome = "assertion-failed";
        result.error = [...failures.map((error) => error.message), result.error]
          .filter(Boolean)
          .join("\n");
      }
    }
  };
