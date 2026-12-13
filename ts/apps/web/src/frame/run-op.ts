/**
 * One Find's one op transport. Inside Revit's WebView an op admitted by the generated catalog
 * (`hostOpSafety[key].allowsFind`, derived from C# `HostOperationDefinition.AllowsFindEffect`) goes
 * to Pe.App in process as `pe.op`; anything else, and every op in a browser (Revit 2023/2024 are
 * browser-only), goes through the shell's Host door: reads on `/call`, the rest journaled on
 * `/actions`.
 */
import { invocationOutcome, type OpenFence } from "@pe/host-contracts/agent";
import { hostOpSafety } from "@pe/host-contracts/generated";
import type {
  HostOperationKey,
  OpRequestOf,
  OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { z } from "zod";
import { admitOp, readOp } from "./host-call";

/**
 * What an op attempt settled to, whichever door answered:
 * - `"ok"` — Revit or Host confirmed success.
 * - `"refused"` — the door refused the request, or the Host confirmed no dispatch.
 * - `"failed"` — the Host reported a dispatched failure or cancellation.
 * - `"unknown"` — the request was sent and may already have run (timeout, detached, or post-send error).
 */
export type OpOutcome<T = unknown> =
  | { ok: true; outcome: "ok"; verdict: string; result: T }
  | { ok: false; outcome: "refused"; verdict: string; error: { code: string; message: string } }
  | {
      ok: false;
      outcome: "failed";
      verdict: "failed" | "cancelled";
      error: { code: string; message: string };
    }
  | { ok: false; outcome: "unknown"; verdict: "unknown"; error: { code: string; message: string } };
const refused = (code: string, message: string): OpOutcome => ({
  ok: false,
  outcome: "refused",
  verdict: "refused",
  error: { code, message },
});
const unknown = (code: string, message: string): OpOutcome => ({
  ok: false,
  outcome: "unknown",
  verdict: "unknown",
  error: { code, message },
});

const opResult = z.object({
  kind: z.literal("pe.op.result"),
  id: z.string(),
  ok: z.boolean(),
  verdict: z.string(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
type FindMessage =
  | { kind: "pe.find.ready" }
  | { kind: "pe.focus-return" }
  | { kind: "pe.op"; id: string; key: string; request: object };
type Listener = (event: { data: unknown }) => void;
type FindWebView = {
  postMessage(message: FindMessage): void;
  addEventListener(event: "message", listener: Listener): void;
  removeEventListener(event: "message", listener: Listener): void;
};
// The global `webview` type lists the pane's own messages; One Find's frozen wire adds these.
const isWebView = (view: unknown): view is FindWebView =>
  typeof view === "object" && view !== null && "postMessage" in view;
export const findPage = (): FindWebView | undefined => {
  const view = window.chrome?.webview;
  return isWebView(view) ? view : undefined;
};

/** A row's verb: typed where the row is built, run when the person picks it. */
export type FindTarget = { key: string; fence: OpenFence | null; session: string | null };
export type FindOp = (target: FindTarget | null) => Promise<OpOutcome>;
export const findOp =
  <K extends HostOperationKey>(key: K, request: OpRequestOf<K>): FindOp =>
  (target) =>
    runOp(key, request, target);

export function runOp<K extends HostOperationKey>(
  key: K,
  request: OpRequestOf<K>,
  target: FindTarget | null,
): Promise<OpOutcome<OpResponseOf<K>>>;
export async function runOp(
  key: HostOperationKey,
  request: object,
  target: FindTarget | null,
): Promise<OpOutcome> {
  const page = findPage();
  const { effect, allowsFind } = hostOpSafety[key];
  if (page && allowsFind) return viaPage(page, key, request);
  if (effect === "Read") {
    try {
      return {
        ok: true,
        outcome: "ok",
        verdict: "ok",
        result: await readOp(key, request, target?.key ?? null, target?.session ?? null),
      };
    } catch (error) {
      return unknown("HostError", error instanceof Error ? error.message : String(error));
    }
  }
  if (!target?.key) return refused("NoDocument", "Open a Revit document to run this here.");
  const { fence, session, key: documentKey } = target;
  if (!fence)
    return refused(
      "NoDocumentFence",
      "Revit has not identified this document's open session. Reopen Find and try again.",
    );
  // Leaving for Revit through Host still leaves the overlay first: `closeOnAdmit`'s exit.
  try {
    page?.postMessage({ kind: "pe.focus-return" });
  } catch (error) {
    return refused("FocusReturnFailed", error instanceof Error ? error.message : String(error));
  }
  try {
    const action = await admitOp(key, request, { key: documentKey, fence, session });
    if (action.state === "detached")
      return unknown("Detached", "Revit did not settle in time; the operation may have run.");
    const { state, reason } = invocationOutcome(action);
    const error = { code: action.state, message: reason ?? state };
    switch (state) {
      case "succeeded":
        return {
          ok: true,
          outcome: "ok",
          verdict: "ok",
          result: "result" in action ? action.result : null,
        };
      case "refused":
      case "stale":
        return { ok: false, outcome: "refused", verdict: state, error };
      case "failed":
      case "cancelled":
        if ("notDispatched" in action && action.notDispatched)
          return { ok: false, outcome: "refused", verdict: state, error };
        return { ok: false, outcome: "failed", verdict: state, error };
      case "outcome-unknown":
        return unknown(error.code, error.message);
      case "running":
        return unknown(error.code, "Revit has not reported an outcome yet.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && "notDispatched" in error && error.notDispatched === true)
      return refused("HostError", message);
    return unknown("HostError", message);
  }
}

function viaPage(page: FindWebView, key: string, request: object): Promise<OpOutcome> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (outcome: OpOutcome) => {
      if (timer !== undefined) clearTimeout(timer);
      try {
        page.removeEventListener("message", hear);
      } catch {
        // Detached WebView may throw on teardown; outcome is already decided.
      }
      resolve(outcome);
    };
    const hear: Listener = ({ data }) => {
      const reply = opResult.safeParse(data);
      if (!reply.success || reply.data.id !== id) return;
      const { ok, verdict, result, error } = reply.data;
      if (ok) return done({ ok: true, outcome: "ok", verdict, result });
      const detail = error ?? { code: verdict, message: `Revit said ${verdict}.` };
      if (verdict === "unknown") return done(unknown(detail.code, detail.message));
      done({ ok: false, outcome: "refused", verdict, error: detail });
    };
    try {
      page.addEventListener("message", hear);
    } catch (error) {
      return done(
        refused("DoorUnavailable", error instanceof Error ? error.message : String(error)),
      );
    }
    timer = setTimeout(
      () => done(unknown("NoReply", "Revit did not answer; the operation may have run.")),
      30_000,
    );
    try {
      page.postMessage({ kind: "pe.op", id, key, request });
    } catch (error) {
      done(unknown("PostFailed", error instanceof Error ? error.message : String(error)));
    }
  });
}
