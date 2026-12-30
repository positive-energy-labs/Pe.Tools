import { invocationOutcome, type OpenFence } from "@pe/host-contracts/agent";
import { hostOpSafety } from "@pe/host-contracts/generated";
import type {
  HostOperationKey,
  OpRequestOf,
  OpResponseOf,
} from "@pe/host-contracts/operation-types";
import { z } from "zod";
import { browserAddress } from "#/route/url";
import { admitOp, postRevitCommand, readOp, type OpenedTarget } from "./host-call";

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
  kind: z.literal("pe.find.ui.result"),
  id: z.string(),
  ok: z.boolean(),
  verdict: z.string(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
type FindMessage =
  | { kind: "pe.find.ready" }
  | {
      kind: "pe.find.ui";
      id: string;
      action: "navigate" | "handoff" | "focus-return";
      args?: object;
    };
type Listener = (event: { data: unknown }) => void;
type FindWebView = {
  postMessage(message: FindMessage): void;
  addEventListener(event: "message", listener: Listener): void;
  removeEventListener(event: "message", listener: Listener): void;
};
const isWebView = (view: unknown): view is FindWebView =>
  typeof view === "object" && view !== null && "postMessage" in view;
export const findPage = (): FindWebView | undefined => {
  const view = window.chrome?.webview;
  return isWebView(view) ? view : undefined;
};

export const returnFindFocus = () => {
  const page = findPage();
  if (browserAddress().pathname === "/find")
    page?.postMessage({ kind: "pe.find.ui", id: crypto.randomUUID(), action: "focus-return" });
  else window.chrome?.webview?.postMessage({ kind: "pe.focus-return" });
};

const nativeDoor = () => (browserAddress().pathname === "/find" ? findPage() : undefined);

export type FindTarget = { key: string; fence: OpenFence | null; session: string | null };
export type FindOp = (target: FindTarget | null) => Promise<OpOutcome>;
type PublicOperationKey = {
  [K in HostOperationKey]: (typeof hostOpSafety)[K]["internal"] extends true ? never : K;
}[HostOperationKey];
export const findOp =
  <K extends PublicOperationKey>(key: K, request: OpRequestOf<K>): FindOp =>
  (target) =>
    runOp(key, request, target);

export const findRevitCommand =
  (commandId: string): FindOp =>
  async (target) => {
    const door = nativeDoor();
    if (door) return viaPage(door, "handoff", { commandId });
    const opened = openForAct(target);
    if ("outcome" in opened) return opened;
    try {
      const said = await postRevitCommand(commandId, opened);
      if (said.kind === "posted") return { ok: true, outcome: "ok", verdict: "ok", result: said };
      if (said.kind !== "refused")
        return unknown("Unconfirmed", "Revit has not confirmed this command.");
      return said.notDispatched || said.code.startsWith("revit.command.")
        ? refused(said.code, said.reason)
        : unknown(said.code, said.reason);
    } catch (error) {
      return unknown("HostError", error instanceof Error ? error.message : String(error));
    }
  };

function openForAct(target: FindTarget | null): OpenedTarget | OpOutcome {
  if (!target?.key) return refused("NoDocument", "Open a Revit document to run this here.");
  const { key, fence, session } = target;
  if (!fence)
    return refused(
      "NoDocumentFence",
      "Revit has not identified this document's open session. Reopen Find and try again.",
    );
  try {
    returnFindFocus();
  } catch (error) {
    return refused("FocusReturnFailed", error instanceof Error ? error.message : String(error));
  }
  return { key, fence, session };
}

export function runOp<K extends PublicOperationKey>(
  key: K,
  request: OpRequestOf<K>,
  target: FindTarget | null,
): Promise<OpOutcome<OpResponseOf<K>>>;
export async function runOp(
  key: PublicOperationKey,
  request: object,
  target: FindTarget | null,
): Promise<OpOutcome> {
  const door = nativeDoor();
  const { effect } = hostOpSafety[key];
  if (door && effect === "Navigate") return viaPage(door, "navigate", request);
  if (effect === "Read" || effect === "TransactRead") {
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
  const opened = openForAct(target);
  if ("outcome" in opened) return opened;
  try {
    const action = await admitOp(key, request, opened);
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

function viaPage(
  page: FindWebView,
  action: "navigate" | "handoff",
  args: object,
): Promise<OpOutcome> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (outcome: OpOutcome) => {
      if (timer !== undefined) clearTimeout(timer);
      try {
        page.removeEventListener("message", hear);
      } catch {}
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
      page.postMessage({ kind: "pe.find.ui", id, action, args });
    } catch (error) {
      done(unknown("PostFailed", error instanceof Error ? error.message : String(error)));
    }
  });
}
