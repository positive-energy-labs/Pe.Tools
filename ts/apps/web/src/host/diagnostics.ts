import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
/**
 * The web's one caught-fault owner. Facts use the receipt schema's closed `diagnostic` body;
 * error messages stay in this tab's memory and never cross the wire.
 */
import { useSyncExternalStore } from "react";
import {
  receiptBodySchema,
  type ReceiptBody,
  type ReceiptFaultCode,
} from "@pe/host-contracts/agent";
import { peClient } from "./pe-client";

type Body = Extract<ReceiptBody, { kind: "diagnostic" }>;
export type DiagnosticFact = Omit<Body, "kind" | "localRef" | "readingLeg" | "code"> & {
  code: ReceiptFaultCode;
};
type Pending = { at: string; body: Body; message: string | null };

type Delivery = "idle" | "sending" | "delivered" | "silent" | "refused" | "unreachable";
export interface DiagnosticsState {
  readonly delivery: Delivery;
  /** Why the last delivery did not land, in the host's words or the transport's. */
  readonly detail: string | null;
  readonly pending: number;
  readonly dropped: number;
  readonly refused: number;
  /** The newest faults this tab caught, local only; the message is never sent. */
  readonly recent: readonly Pending[];
}

const MAX_PENDING = 64;
const RECENT = 8;
const SEND_DEADLINE_MS = 3_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000] as const;

export type Post = (batch: {
  browserSessionId: string;
  dropped: number;
  facts: readonly { at: string; body: Body }[];
}) => Promise<Response>;

const postToHost: Post = (body) =>
  peClient.response("diagnostics.submit", { body: { ...body, facts: [...body.facts] } });

const initialState: DiagnosticsState = {
  delivery: "idle",
  detail: null,
  pending: 0,
  dropped: 0,
  refused: 0,
  recent: [],
};

export class Diagnostics {
  private pending: Pending[] = [];
  private reported = 0;
  private attempt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;
  private downSince: number | null = null;
  private state: DiagnosticsState = initialState;
  private readonly listeners = new Set<() => void>();
  readonly browserSessionId = crypto.randomUUID();

  constructor(
    private readonly post: Post = postToHost,
    private readonly now: () => number = Date.now,
  ) {}

  /** Record one caught fault. Never throws: a broken fact is kept locally as its message only. */
  report(fact: DiagnosticFact, error?: unknown) {
    const parsed = receiptBodySchema.safeParse({ kind: "diagnostic", ...fact });
    const entry: Pending = {
      at: new Date(this.now()).toISOString(),
      body: parsed.success ? (parsed.data as Body) : { kind: "diagnostic", code: fact.code },
      message: error === undefined ? null : error instanceof Error ? error.message : String(error),
    };
    this.pending.push(entry);
    const overflow = this.pending.length > MAX_PENDING;
    if (overflow) this.pending.shift();
    this.publish({
      recent: fact.navigation ? this.state.recent : [entry, ...this.state.recent].slice(0, RECENT),
      dropped: this.state.dropped + (overflow ? 1 : 0),
    });
    this.schedule(0);
  }

  getState = (): DiagnosticsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private schedule(delay: number) {
    if (this.sending || (this.post === postToHost && !browserHasDocument())) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delay);
  }

  private async flush() {
    this.timer = undefined;
    if (this.sending || (!this.pending.length && this.state.dropped === this.reported)) return;
    this.sending = true;
    const batch = this.pending.slice();
    const dropped = this.state.dropped;
    this.publish({ delivery: "sending" });
    let retry = true;
    let next: Partial<DiagnosticsState>;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        this.post({
          browserSessionId: this.browserSessionId,
          dropped: dropped - this.reported,
          facts: batch.map(({ at, body }) => ({ at, body })),
        }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(Error(`no answer in ${SEND_DEADLINE_MS / 1000} s`)),
            SEND_DEADLINE_MS,
          );
        }),
      ]);
      if (res.status === 404 || res.status >= 500) {
        next =
          res.status === 404
            ? {
                delivery: "silent",
                detail: "this host has no diagnostic intake; faults stay in this tab",
              }
            : { delivery: "unreachable", detail: `host answered ${res.status}` };
      } else {
        retry = false;
        const said = res.ok
          ? null
          : ((await res.json().catch((err) => {
              console.error("diagnostics: asynchronous operation failed", err);
              return null;
            })) as { error?: { message?: string } } | null);
        this.pending = this.pending.filter((entry) => !batch.includes(entry));
        this.reported = dropped;
        // The host answered again: the outage it could not hear about is itself a fault.
        if (this.downSince !== null) {
          const elapsedMs = this.now() - this.downSince;
          this.downSince = null;
          this.pending.push({
            at: new Date(this.now()).toISOString(),
            body: { kind: "diagnostic", code: "host.unreachable", elapsedMs },
            message: null,
          });
        }
        next = res.ok
          ? { delivery: "delivered", detail: null }
          : {
              delivery: "refused",
              detail: said?.error?.message ?? `host refused (${res.status})`,
              refused: this.state.refused + batch.length,
            };
      }
    } catch (caught) {
      this.downSince ??= this.now();
      next = {
        delivery: "unreachable",
        detail: caught instanceof Error ? caught.message : String(caught),
      };
    } finally {
      clearTimeout(deadline);
      this.sending = false;
    }
    if (retry) this.schedule(RETRY_MS[Math.min(this.attempt++, RETRY_MS.length - 1)]!);
    else {
      this.attempt = 0;
      if (this.pending.length || this.state.dropped !== this.reported) this.schedule(0);
    }
    this.publish(next);
  }

  private publish(patch: Partial<DiagnosticsState>) {
    this.state = { ...this.state, ...patch, pending: this.pending.length };
    for (const listener of this.listeners) listener();
  }
}

const diagnostics = new Diagnostics();

/** Every caught fault in the web goes through this one call. */
export const reportFault = (fact: DiagnosticFact, error?: unknown) =>
  diagnostics.report(fact, error);

export const useDiagnostics = (owner: Diagnostics = diagnostics): DiagnosticsState =>
  useSyncExternalStore(owner.subscribe, owner.getState, owner.getState);
