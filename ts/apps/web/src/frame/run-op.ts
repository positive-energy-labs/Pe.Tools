/**
 * One Find's one op transport. Inside Revit's WebView an op whose effect cannot open a transaction
 * (`Read`, `Navigate`, `Handoff`) goes to Pe.App in process as `pe.op`; anything else, and every op
 * in a browser (Revit 2023/2024 are browser-only), goes through the shell's Host door: reads on
 * `/call`, the rest journaled on `/actions`. The effect comes from the generated op catalog.
 */
import { hostOpSafety } from "@pe/host-contracts/generated";
import type {
  HostOperationKey,
  OpRequestOf,
  OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { z } from "zod";
import { admitOp, readOp } from "#/shell/host-call";

/** The `pe.op.result` frame, the same whichever door answered. */
export type OpOutcome<T = unknown> =
  | { ok: true; verdict: string; result: T }
  | { ok: false; verdict: string; error: { code: string; message: string } };
const refused = (code: string, message: string): OpOutcome => ({
  ok: false,
  verdict: "refused",
  error: { code, message },
});

/** Mechanically transaction-free: the only effects Pe.App admits on One Find's in-process door. */
const IN_PROCESS = new Set(["Read", "Navigate", "Handoff"]);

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
export const findPage = () => {
  const view = window.chrome?.webview;
  return isWebView(view) ? view : undefined;
};

/** A row's verb: typed where the row is built, run when the person picks it. */
export type FindOp = (docKey: string | null) => Promise<OpOutcome>;
export const findOp =
  <K extends HostOperationKey>(key: K, request: OpRequestOf<K>): FindOp =>
  (docKey) =>
    runOp(key, request, docKey);

export function runOp<K extends HostOperationKey>(
  key: K,
  request: OpRequestOf<K>,
  docKey: string | null,
): Promise<OpOutcome<OpResponseOf<K>>>;
export async function runOp(
  key: HostOperationKey,
  request: object,
  docKey: string | null,
): Promise<OpOutcome> {
  const page = findPage();
  const effect = hostOpSafety[key].effect;
  if (page && IN_PROCESS.has(effect)) return viaPage(page, key, request);
  try {
    if (effect === "Read")
      return { ok: true, verdict: "ok", result: await readOp(key, request, docKey) };
    if (!docKey) return refused("NoDocument", "Open a Revit document to run this here.");
    // Leaving for Revit through Host still leaves the overlay first: `closeOnAdmit`'s exit.
    page?.postMessage({ kind: "pe.focus-return" });
    const action = await admitOp(key, request, docKey);
    if (action.state === "succeeded")
      return { ok: true, verdict: "ok", result: "result" in action ? action.result : null };
    const message = "error" in action && action.error ? String(action.error) : action.state;
    return { ok: false, verdict: action.state, error: { code: action.state, message } };
  } catch (error) {
    return refused("HostRefused", error instanceof Error ? error.message : String(error));
  }
}

function viaPage(page: FindWebView, key: string, request: object): Promise<OpOutcome> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (outcome: OpOutcome) => {
      clearTimeout(timer);
      page.removeEventListener("message", hear);
      resolve(outcome);
    };
    const hear: Listener = ({ data }) => {
      const reply = opResult.safeParse(data);
      if (!reply.success || reply.data.id !== id) return;
      const { ok, verdict, result, error } = reply.data;
      done(
        ok
          ? { ok, verdict, result }
          : { ok, verdict, error: error ?? { code: verdict, message: `Revit said ${verdict}.` } },
      );
    };
    const timer = setTimeout(() => done(refused("NoReply", "Revit did not answer.")), 30_000);
    page.addEventListener("message", hear);
    page.postMessage({ kind: "pe.op", id, key, request });
  });
}
