/**
 * One Find's one op transport. Inside Revit's WebView an op whose effect cannot open a transaction
 * (`Read`, `Navigate`, `Handoff`) goes to Pe.App in process as `pe.op`; anything else, and every op
 * in a browser (Revit 2023/2024 are browser-only), goes to Host: reads on `/call`, the rest
 * journaled on `/actions`. The effect comes from the generated op catalog, never a hand list.
 */
import { documentKeyOf } from "@pe/agent-contracts";
import { hostOpSafety } from "@pe/host-contracts/generated";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { submitAction } from "@pe/mcps/actions";
import { callHostRpc } from "#/host/client";

// wa-1a: replace with generated catalog type. The shapes root approved for wa-1a's C# (crusade
// one-surface-20261208): two new verbs, the recent-views read over `MruViewBuffer`, the `Handoff`
// effect on command posts, and `typeId` on each loaded family type. Delete this block once the
// generated catalog carries them; every other line here already reads the catalog.
const pending = {
  "revit.context.navigate": "Navigate",
  "revit.apply.family.place": "ModelWrite",
  "revit.context.recent-views": "Read",
  "revit.apply.command.execute": "Handoff",
} as const;
type Pending = {
  "revit.context.navigate": {
    request: { viewId?: number; elementIds?: number[] };
    response: { viewId: number; selectedElementIds: number[] };
  };
  "revit.apply.family.place": { request: { symbolId: number }; response: { symbolId: number } };
  "revit.context.recent-views": {
    request: Record<string, never>;
    response: { views: { viewId: number; title: string; viewType: string }[] };
  };
};
export type LoadedFamilyType = { typeName: string; typeId: number };
export const familyTypes = (family: { types: readonly unknown[] }) =>
  family.types as readonly LoadedFamilyType[];
// end wa-1a

type CatalogKey = keyof typeof hostOpSafety;
export type FindOpKey = CatalogKey | keyof Pending;
type Request<K extends FindOpKey> = K extends keyof Pending
  ? Pending[K]["request"]
  : OpRequestOf<K & CatalogKey>;
type Response<K extends FindOpKey> = K extends keyof Pending
  ? Pending[K]["response"]
  : OpResponseOf<K & CatalogKey>;

/** The `pe.op.result` frame, the same whichever door answered. */
export type OpOutcome<T = unknown> =
  | { ok: true; verdict: string; result: T }
  | { ok: false; verdict: string; error: { code: string; message: string } };

const refused = (code: string, message: string) =>
  ({ ok: false, verdict: "refused", error: { code, message } }) as const;

export const effectOf = (key: FindOpKey): string =>
  key in pending ? pending[key as keyof typeof pending] : hostOpSafety[key as CatalogKey].effect;

/** Mechanically transaction-free: the only effects Pe.App admits on One Find's in-process door. */
const IN_PROCESS = new Set(["Read", "Navigate", "Handoff"]);

export type FindMessage =
  | { kind: "pe.find.ready" }
  | { kind: "pe.focus-return" }
  | { kind: "pe.op"; id: string; key: string; request: unknown };
type FindWebView = {
  postMessage(message: FindMessage): void;
  addEventListener(event: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(event: "message", listener: (event: { data: unknown }) => void): void;
};
// The global `webview` type lists the pane's own messages; One Find's frozen wire adds these.
export const findPage = () => window.chrome?.webview as unknown as FindWebView | undefined;

/** A row's verb, typed where it is built and run later. */
export type FindOp = { key: FindOpKey; request: unknown };
export const findOp = <K extends FindOpKey>(key: K, request: Request<K>): FindOp => ({
  key,
  request,
});
export const runFindOp = (op: FindOp, docKey: string | null) =>
  runOp(op.key, op.request as never, docKey);

export function runOp<K extends FindOpKey>(
  key: K,
  request: Request<K>,
  docKey: string | null,
): Promise<OpOutcome<Response<K>>> {
  const page = findPage();
  const effect = effectOf(key);
  if (page && IN_PROCESS.has(effect)) return viaPage(page, key, request);
  if (effect === "Read") return viaCall(key, request, docKey);
  // Leaving for Revit through Host still leaves the overlay first: `closeOnAdmit`'s exit.
  page?.postMessage({ kind: "pe.focus-return" });
  if (!docKey)
    return Promise.resolve(refused("NoDocument", "Open a Revit document to run this here."));
  return viaActions(key, request, docKey);
}

function viaPage<T>(page: FindWebView, key: string, request: unknown): Promise<OpOutcome<T>> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (outcome: OpOutcome<T>) => {
      clearTimeout(timer);
      page.removeEventListener("message", hear);
      resolve(outcome);
    };
    const hear = ({ data }: { data: unknown }) => {
      const reply = data as { kind?: unknown; id?: unknown } & OpOutcome<T>;
      if (reply?.kind !== "pe.op.result" || reply.id !== id) return;
      done(
        reply.ok
          ? { ok: true, verdict: reply.verdict, result: reply.result }
          : {
              ok: false,
              verdict: reply.verdict,
              error: reply.error ?? {
                code: reply.verdict,
                message: `Revit said ${reply.verdict}.`,
              },
            },
      );
    };
    const timer = setTimeout(() => done(refused("NoReply", "Revit did not answer.")), 30_000);
    page.addEventListener("message", hear);
    page.postMessage({ kind: "pe.op", id, key, request });
  });
}

async function viaCall<T>(
  key: string,
  request: unknown,
  docKey: string | null,
): Promise<OpOutcome<T>> {
  try {
    const call = callHostRpc as (...args: unknown[]) => Promise<T>;
    const result = await call(key, request, docKey ? { documentKey: docKey } : {});
    return { ok: true, verdict: "ok", result };
  } catch (error) {
    return refused("HostRefused", error instanceof Error ? error.message : String(error));
  }
}

async function viaActions<T>(key: string, request: unknown, docKey: string): Promise<OpOutcome<T>> {
  try {
    const action = await submitAction(
      {
        id: crypto.randomUUID(),
        key,
        target: { kind: "document", key: documentKeyOf(docKey) },
        input: request as Record<string, unknown>,
      },
      "",
      30_000,
    );
    if (action.state === "succeeded")
      return { ok: true, verdict: "ok", result: ("result" in action ? action.result : null) as T };
    const message = "error" in action && action.error ? String(action.error) : action.state;
    return { ok: false, verdict: action.state, error: { code: action.state, message } };
  } catch (error) {
    return refused("HostRefused", error instanceof Error ? error.message : String(error));
  }
}
