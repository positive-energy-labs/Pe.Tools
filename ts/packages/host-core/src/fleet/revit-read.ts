import {
  feedDep,
  sameOpenFence,
  type DocumentActTarget,
  type ExecutionTarget,
  type NativeReadOutput,
  type NativeValue,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { Effect, Layer } from "effect";
import { RequestIdentity, type RevitSessionRef } from "../ports.ts";
import {
  FeedDeps,
  Refused,
  RevitFleet,
  RevitRead,
  type FleetDocument,
  type FleetRoster,
  type RevitReadArgs,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";

/** Authoritative document freshness token from Revit's open fence + `DocumentChanged` revision. */
export function documentFreshnessVersion(doc: FleetDocument): string {
  const { incarnationId, openId, keyEpoch } = doc.act.fence;
  return `doc:${incarnationId}:${openId}:${keyEpoch}:${doc.changeRevision}`;
}

/** Authoritative session freshness token for session-only reads with no document target. */
export function sessionFreshnessVersion(session: RevitSessionRef): string {
  return `session:${session.sessionId}:${session.process.instanceId}:${session.process.id}:${session.process.startUtcUnixMs}`;
}

function resolveTarget(
  target: ExecutionTarget,
  roster: FleetRoster,
):
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly act: DocumentActTarget | null;
      readonly doc: FleetDocument | null;
      readonly session: RevitSessionRef | null;
    }
  | { readonly ok: false; readonly refusal: Refused } {
  if (target.kind === "host") {
    return {
      ok: false,
      refusal: new Refused({
        problem: "session-required",
        message: "Native Revit reads require a Revit session or document target.",
        status: 409,
      }),
    };
  }

  if (target.kind === "session") {
    const byId = roster.sessions.find((s) => s.sessionId === target.session);
    if (byId) return { ok: true, sessionId: byId.sessionId, act: null, doc: null, session: byId };
    const bySdk = roster.sessions.filter((s) => s.sdkSessionId === target.session);
    if (bySdk.length === 1) {
      return {
        ok: true,
        sessionId: bySdk[0]!.sessionId,
        act: null,
        doc: null,
        session: bySdk[0]!,
      };
    }
    return {
      ok: false,
      refusal: new Refused({
        problem: bySdk.length > 1 ? "session-ambiguous" : "no-revit-session",
        message:
          bySdk.length > 1
            ? `Session selector '${target.session}' matches more than one Revit session.`
            : `No connected Revit session matches '${target.session}'.`,
        status: bySdk.length > 1 ? 409 : 503,
      }),
    };
  }

  if (target.kind === "sdk-session") {
    const sel = target.selection;
    const matches = roster.sessions.filter((s) => {
      if ("id" in sel && sel.id !== undefined) return s.sdkSessionId === sel.id;
      if ("pid" in sel && sel.pid !== undefined) return s.process.id === sel.pid;
      if ("year" in sel && sel.year !== undefined) return String(s.year) === String(sel.year);
      return false;
    });
    if (matches.length === 1) {
      return {
        ok: true,
        sessionId: matches[0]!.sessionId,
        act: null,
        doc: null,
        session: matches[0]!,
      };
    }
    return {
      ok: false,
      refusal: new Refused({
        problem: matches.length > 1 ? "session-ambiguous" : "no-revit-session",
        message:
          matches.length > 1
            ? "SDK session selector matches more than one Revit session."
            : "No connected Revit session matches the SDK selector.",
        status: matches.length > 1 ? 409 : 503,
      }),
    };
  }

  // Document target
  const matches = roster.documents.filter(
    (doc) =>
      doc.act.key === target.key &&
      (target.session === undefined || doc.sessionId === target.session),
  );
  if (matches.length === 0) {
    return {
      ok: false,
      refusal: new Refused({
        problem: "document-closed",
        message: "No open Revit document holds this document key.",
        status: 409,
      }),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      refusal: new Refused({
        problem: "ambiguous",
        message: "More than one open Revit document holds this document key.",
        status: 409,
      }),
    };
  }
  const matched = matches[0]!;
  if ("fence" in target && target.fence && !sameOpenFence(matched.act.fence, target.fence)) {
    return {
      ok: false,
      refusal: new Refused({
        problem: "stale-fence",
        message: "The document opening changed before read admission.",
        status: 409,
      }),
    };
  }
  const session = roster.sessions.find((s) => s.sessionId === matched.sessionId) ?? null;
  return { ok: true, sessionId: matched.sessionId, act: matched.act, doc: matched, session };
}

/**
 * Read-only face of `RevitFleet`, the sole Revit door inside `ReadR`.
 * Every call records its canonical `FeedDep` into `FeedDeps` before reading.
 */
export const revitReadLayer: Layer.Layer<RevitRead, never, RevitFleet> = Layer.effect(
  RevitRead,
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;

    const documents = Effect.gen(function* () {
      const deps = yield* FeedDeps;
      yield* deps.record(feedDep.inventory);
      const roster = yield* fleet.roster;
      return roster.documents;
    });

    const native = Effect.fn("RevitRead.native")(function* <K extends CatalogReadKey>(
      key: K,
      args: RevitReadArgs<K>,
    ): Effect.fn.Return<NativeValue<K>, Refused, FeedDeps | RequestIdentity> {
      const deps = yield* FeedDeps;
      const identity = yield* RequestIdentity;

      const safety = hostOpSafety[key];
      if (!safety || (safety.effect !== "Read" && safety.effect !== "TransactRead")) {
        return yield* new Refused({
          problem: "read.intent",
          message: `Only declared native Reads can be admitted through RevitRead ('${key}').`,
          status: 409,
        });
      }

      if (args.target.kind === "document") {
        yield* deps.record(feedDep.document(args.target.key));
      } else {
        yield* deps.record(feedDep.inventory);
      }

      const roster = yield* fleet.roster;
      const resolved = resolveTarget(args.target, roster);
      if (!resolved.ok) {
        return yield* resolved.refusal;
      }

      const requestId = crypto.randomUUID();
      // Revit's `OpCallGate.Require` admits an `Internal == true` Read only with its owner's
      // provenance; the caller names it (D-015), and it is part of the intent like on `/op`.
      const via: string | null = args.via;
      const intentSha = sha256Hex(
        JSON.stringify({
          caller: identity.caller.kind,
          sessionId: resolved.sessionId,
          key,
          request: args.request ?? {},
          target: resolved.act,
          ...(via !== null ? { via } : {}),
        }),
      );

      const dispatched = yield* fleet.dispatch({
        requestId,
        intentSha,
        sessionId: resolved.sessionId,
        key,
        body: args.request ?? {},
        target: resolved.act,
        via,
      });

      switch (dispatched.outcome.kind) {
        case "succeeded": {
          // ProductOpDispatcher.ResolveSdkDocument (ProductOpDispatcher.cs:187–198) enforces the
          // fence before execution. Pe.Revit.Sdk 0.1.0-beta.242 omits ranOn on success
          // (DocRoutes.cs:1033–1046), so only a malformed or conflicting report refuses this read.
          if (
            args.target.kind === "document" &&
            "fence" in args.target &&
            (dispatched.ranOnMalformed ||
              (dispatched.ranOn !== null &&
                (dispatched.ranOn.key !== args.target.key ||
                  !sameOpenFence(dispatched.ranOn.fence, args.target.fence))))
          ) {
            return yield* new Refused({
              problem: "stale-fence",
              status: 409,
              message: "The native read did not confirm the requested document opening.",
            });
          }
          const body = dispatched.outcome.result as NativeReadOutput<K>;
          // Authoritative observation version from pre-dispatch Revit document freshness (open fence
          // + monotonic `DocumentChanged` changeRevision) — NEVER hashing volatile per-call response
          // fields (`document.readAt`, `elapsedMs`, unstable array order) (D-010), and NEVER
          // re-reading post-dispatch roster so a racing `DocumentChanged` cannot mislabel an
          // N-observed read as N+1 (P-109).
          const version =
            args.version ??
            (resolved.doc
              ? documentFreshnessVersion(resolved.doc)
              : resolved.session
                ? sessionFreshnessVersion(resolved.session)
                : `session:${resolved.sessionId}`);
          return {
            body,
            version,
          };
        }
        case "failed":
          return yield* new Refused({
            problem: "native.failed",
            message: dispatched.outcome.message,
            status: dispatched.outcome.status,
          });
        case "refused":
          return yield* new Refused({
            problem: "native.refused",
            message: dispatched.outcome.message,
            status: 409,
          });
        case "cancelled":
          return yield* new Refused({
            problem: "native.cancelled",
            message: "Native read was cancelled.",
            status: 499,
          });
        case "unknown":
          return yield* new Refused({
            problem: "native.unknown",
            message: dispatched.outcome.message,
            status: 503,
          });
      }
    });

    return RevitRead.of({ native, documents });
  }),
);
