import { randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import type { peRoutes } from "@pe/mcps/product-catalog";
import {
  canonicalRouteInput,
  documentActTargetSchema,
  sameOpenFence,
  type Caller,
  type DocumentActTarget,
  type Origin,
} from "@pe/agent-contracts";
import type { PaneIntent, PaneSync, RevitPaneSelector } from "@pe/agent-contracts/browser";
import { runtimeOwnerRejection } from "@pe/host-contracts/service-identity";
import type { BridgeSessionView } from "@pe/host-internal/bridge";
import { hostOwnership } from "./host-ownership.ts";

export const nativeViewHeader = "x-pe-native-view";
type Registration = z.infer<(typeof peRoutes)["page.native-view.register"]["body"]>;
type Reading = PaneSync & { seen: number };
type PaneReply = Record<string, unknown>;
type Pea = Extract<Caller, { kind: "pea" }>;
type Claim =
  | { stage: "offered" | "checking" | "claimed" }
  | { stage: "confirming"; nonce: string; confirm: (current: boolean) => void };
type Pending = {
  intent: PaneIntent;
  navigation: string;
  pea: Pea;
  current: () => Promise<boolean>;
  open: () => boolean;
  claim: Claim;
  finish: (answer: PaneReply) => void;
};
type View = Registration & { id: string; pane?: Reading; pending?: Pending };
const freshness = 3500;
const trouble = (text: string) => ({ isError: true, text });
const stale = () => trouble("The PE Tools pane, control, or model opening changed.");
const sameDocument = (a: DocumentActTarget, b: DocumentActTarget) =>
  a.key === b.key && sameOpenFence(a.fence, b.fence);
const sameMount = (
  a: Pick<Reading, "load" | "navigation">,
  b: Pick<Reading, "load" | "navigation">,
) => a.load === b.load && a.navigation === b.navigation;
const shows = (controls: PaneSync["controls"], control: PaneIntent["control"]) =>
  controls.some(
    (candidate) =>
      candidate.id === control.id &&
      canonicalRouteInput(candidate) === canonicalRouteInput(control),
  );

export function paneOpening(sessions: readonly BridgeSessionView[], selector: RevitPaneSelector) {
  const { session, processIncarnation } = selector.sdkSession;
  const matches = sessions.filter((row) => row.connected && row.sdkSessionId === session);
  const [owner] = matches;
  if (
    matches.length !== 1 ||
    !owner?.sessionId ||
    runtimeOwnerRejection(hostOwnership, owner) ||
    owner.processId !== processIncarnation.pid ||
    owner.processStartUtcUnixMs !== processIncarnation.startedAt
  )
    return null;
  const documents = owner.state?.openDocuments.filter((row) => row.key === selector.documentKey);
  const [row] = documents ?? [];
  if (documents?.length !== 1 || !row?.isActive || row.window === "headless") return null;
  const document = documentActTargetSchema.safeParse({ key: row.key, fence: row.fence }).data;
  return document && { session: owner.sessionId, document };
}

export function nativeViews() {
  const views = new Map<string, View>();
  const live = (view: View) => [...views.values()].includes(view);
  const reading = (view: View) =>
    live(view) && view.pane && Date.now() - view.pane.seen <= freshness ? view.pane : undefined;
  const retire = (credential: string) => {
    const view = views.get(credential);
    if (view?.pending && view.pending.claim.stage !== "claimed") view.pending.finish(stale());
    return views.delete(credential);
  };
  return {
    register(view: Registration) {
      if (view.surface === "revit-pane") {
        for (const [credential, old] of views) {
          if (old.session === view.session && old.surface === view.surface) retire(credential);
        }
      }
      const credential = randomBytes(32).toString("base64url");
      views.set(credential, { ...view, id: randomUUID() });
      return credential;
    },
    read: (request: Request) => views.get(request.headers.get(nativeViewHeader) ?? ""),
    retire: (request: Request) => retire(request.headers.get(nativeViewHeader) ?? ""),
    retireSession(session: string) {
      for (const [credential, view] of views) if (view.session === session) retire(credential);
    },
    present(view: View, pulse: PaneSync) {
      if (view.surface !== "revit-pane" || !live(view)) return null;
      view.pane = { ...pulse, seen: Date.now() };
      const pending = view.pending;
      if (!pending || pending.claim.stage === "claimed") return null;
      if (
        !pending.open() ||
        !sameMount(view.pane, { load: pending.intent.load, navigation: pending.navigation }) ||
        pulse.document !== pending.intent.control.document.key ||
        !shows(pulse.controls, pending.intent.control)
      ) {
        pending.finish(stale());
        return null;
      }
      const claim = pending.claim;
      if (claim.stage === "confirming") {
        if (pulse.confirmation !== claim.nonce)
          return { ...pending.intent, confirmation: claim.nonce };
        pending.claim = { stage: "claimed" };
        claim.confirm(true);
      }
      return claim.stage === "offered" ? pending.intent : null;
    },
    bind(
      session: string,
      document: DocumentActTarget,
      exact: () => Promise<boolean>,
      open: () => boolean,
    ) {
      const matched = [...views.values()].filter(
        (view) => view.session === session && reading(view)?.document === document.key,
      );
      const [view] = matched;
      const mount = view && reading(view);
      if (matched.length !== 1 || !mount) return null;
      const controls = () => {
        const current = reading(view);
        if (!current || !sameMount(mount, current)) return undefined;
        return current.controls.filter((control) => sameDocument(control.document, document));
      };
      return {
        actor: view.id,
        document,
        controls,
        async press(origin: Origin, control: PaneIntent["control"]) {
          if (origin.caller.kind !== "pea" || !(await exact())) return stale();
          if (!shows(controls() ?? [], control))
            return trouble("Snapshot the current PE Tools pane and name one disclosed control.");
          if (view.pending) return trouble("The PE Tools pane is finishing another action.");
          const { promise, resolve } = Promise.withResolvers<PaneReply>();
          let timer: ReturnType<typeof setTimeout>;
          let expiry: ReturnType<typeof setTimeout>;
          const pending: Pending = {
            intent: { id: randomUUID(), load: mount.load, control },
            navigation: mount.navigation,
            pea: origin.caller,
            current: exact,
            open,
            claim: { stage: "offered" },
            finish(response) {
              clearTimeout(timer);
              clearTimeout(expiry);
              if (view.pending === pending) view.pending = undefined;
              if (pending.claim.stage === "confirming") pending.claim.confirm(false);
              resolve(response);
            },
          };
          timer = setTimeout(
            () =>
              pending.finish(
                pending.claim.stage === "claimed"
                  ? {
                      ...trouble(
                        "The pane submitted the press. Check its receipt with op:action.read before pressing again.",
                      ),
                      actionId: pending.intent.id,
                    }
                  : stale(),
              ),
            150_000,
          ).unref();
          expiry = setTimeout(() => {
            if (pending.claim.stage !== "claimed") pending.finish(stale());
          }, 6000).unref();
          view.pending = pending;
          return promise;
        },
      };
    },
    async claim(
      id: string,
      caller: Caller,
      key: string,
      document: DocumentActTarget | undefined,
      input: unknown,
      mode: string | undefined,
    ) {
      if (caller.kind !== "page" || !document || caller.load?.view?.surface !== "revit-pane")
        return null;
      const view = [...views.values()].find(({ id }) => id === caller.load?.view?.id);
      const pending = view?.pending;
      const current = view && reading(view);
      if (
        !view ||
        !pending ||
        !current ||
        pending.claim.stage !== "offered" ||
        pending.intent.id !== id ||
        pending.intent.control.key !== key ||
        pending.intent.control.mode !== mode ||
        canonicalRouteInput(pending.intent.control.input) !== canonicalRouteInput(input ?? {}) ||
        pending.intent.load !== caller.load.id ||
        !sameDocument(pending.intent.control.document, document) ||
        !sameMount(current, { load: pending.intent.load, navigation: pending.navigation })
      )
        return null;
      pending.claim = { stage: "checking" };
      const owned = await pending.current().catch(() => false);
      if (view.pending !== pending) return null;
      if (!owned || !pending.open()) {
        pending.finish(stale());
        return null;
      }
      // Only a response to this nonce proves the same control was present after SDK custody was checked.
      const { promise, resolve } = Promise.withResolvers<boolean>();
      pending.claim = { stage: "confirming", nonce: randomUUID(), confirm: resolve };
      if (!(await promise)) return null;
      return {
        initiator: pending.pea,
        sourceRevision: pending.intent.control.sourceRevision,
        finish: pending.finish,
      };
    },
  };
}
export type NativeViews = ReturnType<typeof nativeViews>;
