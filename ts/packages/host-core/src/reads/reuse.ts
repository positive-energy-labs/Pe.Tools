import {
  canonicalRouteInput,
  type DocumentActTarget,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { Context, Duration, Effect, Layer } from "effect";
import { z } from "zod";
import { PublicationCurrent } from "../cache/heavy-read-cache.ts";
import { FleetIntake } from "../fleet/revit-fleet.ts";
import { dispatchRead, ReadTrace, resolveRoster } from "../fleet/revit-read.ts";
import { type RevitSessionRef } from "../ports.ts";
import { neverSent, RevitFleet, Refused } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { ReadDoorMaxRetries } from "./door.ts";

// A missing observation, an unread placement or a partial capture is never a reusable answer.
// Reject inconsistent samples within a turn. Even coherent samples may be one-shot across turns.
const evidenceSchema = z.object({
  evidence: z.object({
    documentKey: z.string(),
    revision: z.int().positive(),
    coverage: z.array(z.unknown()).max(0),
    sources: z
      .array(
        z.object({
          placement: z.object({
            hostDocumentKey: z.string(),
            linkUniqueId: z.string().min(1).nullish(),
          }),
          documentKey: z.string().min(1),
          availability: z.literal("loaded"),
          revision: z.object({
            kind: z.literal("observed"),
            epoch: z.int().positive(),
            version: z.string().nullish(),
          }),
          toHost: z.array(z.number()).length(16),
        }),
      )
      .min(1),
  }),
});
// A partially readable status may still prove that the host changed or acquired a link.
// Losing eligibility must not erase that observation after a previously link-free render.
const observedHost = z.object({
  evidence: z.object({
    documentKey: z.string(),
    revision: z.int().positive().optional().catch(undefined),
    sources: z.array(z.unknown()).catch([]),
  }),
});
const linkPlacement = z.object({
  placement: z.object({ hostDocumentKey: z.string(), linkUniqueId: z.string().min(1) }),
});
function observe(raw: unknown, key: DocumentKey, schedule: boolean) {
  const host = observedHost.safeParse(raw).data?.evidence;
  if (!host || host.documentKey !== key) return;
  return {
    epoch: host.revision,
    linked:
      schedule &&
      host.sources.some((s) => linkPlacement.safeParse(s).data?.placement.hostDocumentKey === key),
    basis: nativeBasis(raw, key, schedule),
  };
}
function nativeBasis(raw: unknown, key: DocumentKey, schedule: boolean) {
  const e = evidenceSchema.safeParse(raw).data?.evidence;
  if (!e || e.documentKey !== key || (schedule && e.sources.length !== 1)) return;
  const seen = new Set<string>();
  for (const source of e.sources) {
    const id = source.placement.linkUniqueId ?? "";
    if (source.placement.hostDocumentKey !== key || seen.has(id)) return;
    if (!id && (source.documentKey !== key || source.revision.epoch !== e.revision)) return;
    seen.add(id);
  }
  if (seen.has(""))
    return sha256Hex(
      canonicalRouteInput([key, e.revision, e.sources.map(canonicalRouteInput).sort()]),
    );
}

type Target = DocumentActTarget & { session: string };
type Question<A> = {
  readonly target: { key: DocumentKey; session?: string; fence?: OpenFence };
  readonly caller: string;
  readonly request: unknown;
  readonly pinned: boolean;
  readonly decode: (
    body: unknown,
    version: string,
    target: Target,
    session: RevitSessionRef,
  ) => Effect.Effect<A, Refused>;
} & (
  | { readonly key: "revit.detail.space-sweep"; readonly schedule?: never }
  | {
      readonly key: "revit.detail.schedules";
      readonly schedule: {
        readonly id: (value: A) => string;
        readonly load: (id: string) => Effect.Effect<A | undefined>;
        readonly publish: (value: A) => Effect.Effect<unknown, Refused>;
      };
    }
);

// Bound both retained digests (ASCII SHA-256 hex) and UTF-8 bytes. Only a schedule ID is retained.
const maxBytes = 4 * 1024 * 1024;
const maxEntries = 32;
const makeReuse = Effect.gen(function* () {
  const fleet = yield* RevitFleet;
  const intake = yield* FleetIntake;
  const answers = new Map<string, { opening: object; native: string; payload: Uint8Array }>();
  let bytes = 0;
  const forget = (key: string) => {
    const old = answers.get(key);
    if (old) {
      bytes -= key.length + old.native.length + old.payload.byteLength;
      answers.delete(key);
    }
  };
  const remember = (key: string, opening: object, native: string, json: string) => {
    forget(key);
    const payload = new TextEncoder().encode(json);
    const size = key.length + native.length + payload.byteLength;
    if (size > maxBytes) return false;
    while (answers.size >= maxEntries || bytes + size > maxBytes)
      forget(answers.keys().next().value!);
    answers.set(key, { opening, native, payload });
    bytes += size;
    return true;
  };
  const read = Effect.fn("ReadReuse.read")(function* <A>(spec: Question<A>) {
    const { key, request, caller, schedule } = spec;
    const selector = {
      documentKey: spec.target.key,
      documentFence: spec.target.fence,
      bridgeSessionId: spec.target.session,
    };
    const trace = crypto.randomUUID();
    let sent = false; // After any dispatch, no later pre-send refusal proves this read never ran.
    const send = (...args: Parameters<typeof dispatchRead>) =>
      dispatchRead(...args).pipe(
        Effect.tap(() => Effect.sync(() => (sent = true))),
        Effect.tapError((e) => Effect.sync(() => (sent ||= !neverSent(e)))),
      );
    const report = (outcome: string, reason: string) =>
      Effect.gen(function* () {
        const fields = { trace, key, outcome, reason, entries: answers.size, bytes };
        yield* Effect.annotateCurrentSpan(fields);
        yield* Effect.logInfo("read.reuse " + JSON.stringify(fields));
      });
    const evaluate = Effect.gen(function* () {
      const admitted = resolveRoster(yield* fleet.roster, selector, "native");
      if (admitted instanceof Refused) return yield* admitted;
      const target: Target = { ...admitted.document!.act, session: admitted.sessionId };
      const exact = {
        documentKey: target.key,
        documentFence: target.fence,
        bridgeSessionId: target.session,
      };
      const digest = sha256Hex(canonicalRouteInput([key, target, request]));
      const probe = Effect.gen(function* () {
        const [duration, result] = yield* send(
          fleet,
          exact,
          "revit.detail.space-status",
          {},
          null,
          { caller },
        ).pipe(Effect.result, Effect.timed);
        yield* Effect.logInfo(
          "read.probe " + JSON.stringify({ trace, key, ms: Duration.toMillis(duration) }),
        );
        if (result._tag === "Success") return observe(result.success.body, target.key, !!schedule);
        if (result.failure.problem === "native.probe-unavailable") return undefined;
        if (result.failure.problem !== "native.failed" || result.failure.status === 499)
          return yield* result.failure;
        return undefined;
      });
      const retries = yield* ReadDoorMaxRetries;
      for (let retry = 0; retry <= retries; retry++) {
        const roster = yield* fleet.roster;
        const resolved = resolveRoster(roster, exact, "native");
        if (resolved instanceof Refused) return yield* resolved;
        const doc = resolved.document!;
        if (schedule && doc.isFamilyDocument === true)
          return yield* new Refused({
            problem: "target.wrong-document-kind",
            status: 409,
            message: "Schedules require a project document.",
          });
        const opening = intake.basis(doc);
        if (!opening) continue;
        const current = () => intake.basis(doc) === opening;
        // The same opening serializes lookup through publication. Other openings never wait on it.
        const result = yield* opening.withPermit(
          Effect.gen(function* () {
            if (!current()) return;
            const eligible = roster.complete && spec.pinned && intake.complete;
            const cached = eligible ? answers.get(digest) : undefined;
            let candidate: A | undefined;
            if (cached?.opening === opening) {
              const json = new TextDecoder().decode(cached.payload);
              candidate = schedule ? yield* schedule.load(json) : JSON.parse(json);
            }
            // Always validate AFTER async by-id lookup. The SDK can still be holding back an edit.
            const sample = eligible ? yield* probe : undefined;
            const before = intake.complete ? sample?.basis : undefined;
            if (!current()) return;
            const hit = before && cached?.native === before && candidate !== undefined;
            let value: A;
            let native = before;
            if (hit) value = candidate!;
            else {
              forget(digest);
              // Without a wired observer, whole status operations can each mint a coherent but
              // unique epoch. Qualify repeatability before rendering so this costs one fresh grid,
              // while a proven change across the render itself still rejects that grid.
              if (before && schedule && (yield* probe)?.basis !== before) native = undefined;
              if (!current()) return;
              const answer = yield* send(fleet, exact, key, request, null, { caller });
              if (!current()) return;
              value = yield* spec.decode(answer.body, answer.version, target, resolved.session);
              if (native && schedule) {
                const after = yield* probe;
                native = after?.basis;
                if (
                  after?.linked ||
                  (after?.epoch && after.epoch !== sample?.epoch) ||
                  (native && native !== before)
                )
                  return;
              } else if (
                !schedule &&
                before &&
                nativeBasis(answer.body, target.key, false) !== before
              )
                native = undefined;
            }
            if (!current()) return;
            const publishable = () => current() && (!hit || intake.complete);
            if (!publishable()) return;
            if (schedule)
              yield* schedule
                .publish(value)
                .pipe(Effect.provideService(PublicationCurrent, publishable));
            if (!publishable()) return;
            if (hit) yield* report("hit", "validated");
            else if (!eligible || !intake.complete)
              yield* report("fresh-unstored", spec.pinned ? "incomplete roster" : "active view");
            else if (!native)
              yield* report("fresh-unstored", "incomplete or unrepeatable evidence");
            else if (
              remember(
                digest,
                opening,
                native,
                schedule ? schedule.id(value) : JSON.stringify(value),
              )
            )
              yield* report("miss", cached ? "basis changed" : "cold");
            else yield* report("fresh-unstored", "oversize");
            if (publishable()) return { value, target };
          }),
        );
        if (result) return result;
      }
      return yield* new Refused({
        problem: "read.refresh-needed",
        status: 409,
        message: "Revit changed while reading. Read again.",
      });
    });
    return yield* evaluate.pipe(
      Effect.catchIf(
        (e) => sent && neverSent(e),
        ({ problem, status, message }) =>
          Effect.fail(new Refused({ problem, status, message, dispatched: "unknown" })),
      ),
      Effect.provideService(ReadTrace, trace),
      Effect.tapError((error) => report("refused", error.problem)),
    );
  });
  return { read, usage: () => ({ entries: answers.size, bytes }) };
});
export class ReadReuse extends Context.Service<ReadReuse, Effect.Success<typeof makeReuse>>()(
  "pe/ReadReuse",
) {}
export const readReuseLayer = Layer.effect(ReadReuse, makeReuse);
