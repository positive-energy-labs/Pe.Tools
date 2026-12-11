import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { z } from "zod";
import {
  historyPointSchema,
  historyPoseSchema,
  recordedWorkSchema,
  documentKeySchema,
  type HistoryBinding,
  type HistoryPoint,
  type HistoryPose,
  type DocumentKey,
  type RecordingPoint,
  type RecordingPointReason,
  type Caller,
} from "@pe/host-contracts/agent";
import { canonicalRouteInput as canonicalJson } from "@pe/host-contracts/agent";
import type { RecordingReader, RecordingWriter } from "@pe/host-internal/input-recording";
import { recordingReadSetReferences } from "../recording-points.ts";
import { readSetRecords } from "../input-occurrence.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { immutable } from "@pe/host-internal/reads/evaluator";
import type { Publication, Publications } from "./publications.ts";

const fail = (message: string) =>
  new InvalidRead({ message, status: 409, problem: "history.unavailable" });
export function localHistory(caller: Caller) {
  if (caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via)))
    return;
  throw new InvalidRead({
    message: "History is local; sharing a recording needs explicit publication",
    status: 403,
    problem: "history.local-only",
  });
}
const json = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(value)));
type Published = {
  generation: number;
  binding: HistoryBinding;
  pose: HistoryPose;
  address: DocumentKey;
};

/** Off-path History capture: publications answer live first, then persist FIFO onto cache.db. */
export class History {
  private readonly published = new Map<string, Published>();
  // Recording-owned references to durable takings, not live Values, slots or read leases.
  private readonly recorded = new Map<string, Published>();
  private readonly poses = new Map<string, HistoryPose>();
  private readonly synced = new Set<string>();
  private pending: Promise<unknown> = Promise.resolve();
  private problem: string | null = null;
  constructor(
    private readonly reader: RecordingReader,
    private readonly run: <A>(effect: Effect.Effect<A, InvalidRead>) => Promise<A>,
    private readonly writer?: RecordingWriter,
    private readonly ledger?: Publications,
  ) {}

  /** Queue publication persistence off the live read path in FIFO order. */
  enqueueRecord(
    subscription: string,
    read: string,
    pose: HistoryPose,
    address: DocumentKey,
    publication: Publication<unknown>,
    prepare?: () => Promise<void>,
  ): void {
    const step = this.pending.then(async () => {
      try {
        await prepare?.();
        const commit = await this.record(subscription, read, pose, address, publication);
        commit();
      } catch (error) {
        this.problem = String(error);
      }
    });
    this.pending = step;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const current = this.pending;
      await current;
      if (this.pending === current) break;
    }
    if (this.writer) await this.run(this.writer.flush);
  }

  /** Only recording is ancillary (K4); live inventory and read-set preparation must already succeed. */
  async record(...args: Parameters<History["keep"]>): Promise<() => void> {
    if (!this.writer || this.writer.capture.truncated()) return () => {};
    try {
      const commit = await this.keep(...args);
      return this.writer.capture.truncated() ? () => {} : commit;
    } catch (error) {
      const at = this.writer.capture.begin();
      const problem = error instanceof InvalidRead ? error.problem : undefined;
      if (at !== null)
        await this.run(
          this.writer.capture.stop(
            at,
            problem === "recording.full"
              ? "full"
              : problem === "recording.unsupported"
                ? "unsupported"
                : "io",
            { site: "builtin", op: "history.record" },
          ),
        );
      return () => {};
    }
  }
  private stopped() {
    const stop = this.reader.truncation;
    return stop
      ? `History stopped at ${new Date(stop.stoppedAt).toISOString()}: ${stop.reason}`
      : null;
  }

  private async keep(
    subscription: string,
    read: string,
    pose: HistoryPose,
    address: DocumentKey,
    publication: Publication<unknown>,
  ): Promise<() => void> {
    if (!this.writer || this.writer.capture.truncated()) return () => {};
    const value = publication.value;
    if (!value) throw fail("No Value to record");
    await this.run(recordingReadSetReferences(this.reader, address, value.inputs));
    const taking = await this.run(
      this.writer.append(
        {
          input: { kind: "publication", key: publication.key },
          scope: canonicalJson([address, pose.instance, read]),
          outputVersion: "publication-1",
        },
        { kind: "observed", value: json(publication) },
      ),
    );
    const kept: Published = immutable({
      generation: publication.generation,
      address,
      pose,
      binding: {
        subscription,
        instance: pose.instance,
        read,
        key: publication.key,
        version: publication.version,
        evaluation: value.evaluation,
        inputs: value.inputs,
        taking: taking.id,
        state: publication.state === "current" ? "current" : "refresh-needed",
        reason: publication.reason,
      },
    });
    return () => {
      this.published.set(subscription, kept);
      this.recorded.set(canonicalJson([address, pose.instance, read]), kept);
      this.poses.set(canonicalJson([address, pose.instance]), pose);
      const basis = canonicalJson([
        address,
        value.trace.filter((t) => t.name === "document-mark").map((t) => t.hash),
      ]);
      if (!this.synced.has(basis)) {
        this.synced.add(basis);
        this.enqueue(address, { kind: "synced" });
      }
    };
  }

  /** The live ledger owns membership; deleting a binding here never changes an archived point. */
  private openPublications() {
    for (const [subscription, kept] of this.published) {
      const current = this.ledger?.publication(subscription);
      if (
        !current?.value ||
        current.generation !== kept.generation ||
        current.key !== kept.binding.key ||
        current.version !== kept.binding.version ||
        current.value.evaluation !== kept.binding.evaluation
      )
        this.published.delete(subscription);
    }
    return [...this.published.values()];
  }

  async pose(address: DocumentKey, raw: unknown) {
    if (!this.writer) throw fail("History capture is off");
    await this.drain();
    const pose = historyPoseSchema.parse(raw);
    if (
      !this.openPublications().some(
        (p) => p.address === address && p.pose.instance === pose.instance,
      )
    )
      throw fail("No host publication for this Page");
    this.poses.set(canonicalJson([address, pose.instance]), immutable(pose));
  }

  /** Snapshot the ledger now, before queued IO can observe a later publication. */
  private snapshot(address: DocumentKey, reason: RecordingPointReason): RecordingPoint {
    if (!this.writer) throw fail("History capture is off");
    if (this.writer.capture.truncated()) throw fail("History storage is full or unavailable");
    const live = this.openPublications().filter((p) => p.address === address);
    // With no live pane, an explicit capture keeps the last recorded evidence; it runs no read.
    const slots = live.length
      ? live
      : [...this.recorded.values()].filter((p) => p.address === address);
    if (!slots.length) throw fail("No published Values for this document");
    const end = this.writer.takingCursor();
    return {
      version: 1,
      id: randomUUID() as RecordingPoint["id"],
      document: address,
      reason,
      at: Date.now(),
      identity: this.reader.identity,
      takingRange: { start: 0, end },
      bindings: [],
      history: json({
        address,
        poses: [...new Set(slots.map((p) => p.pose.instance))].map(
          (instance) => this.poses.get(canonicalJson([address, instance]))!,
        ),
        publications: slots.map((p) => {
          const latest = this.ledger?.publication(p.binding.subscription);
          return {
            ...p.binding,
            ...(latest ? { state: latest.state, reason: latest.reason } : {}),
          };
        }),
      }),
    };
  }
  capture(address: DocumentKey, reason: RecordingPointReason = { kind: "captured" }) {
    if (!this.writer) throw fail("History capture is off");
    if (this.writer.capture.truncated()) throw fail("History storage is full or unavailable");
    const write = this.pending.then(async () => {
      await this.run(this.writer!.flush);
      const point = this.snapshot(address, reason);
      // Every root must still be complete; an ancillary input capture failure cannot mint a point.
      for (const binding of historyPointSchema.parse(point).history.publications)
        await this.run(readSetRecords(this.reader, binding.inputs));
      if (this.writer!.capture.truncated()) throw fail(this.stopped()!);
      await this.run(this.writer!.points.keep(point));
      this.problem = null;
      return historyPointSchema.parse(point);
    });
    this.pending = write.catch((error: unknown) => {
      this.problem = String(error);
    });
    return write;
  }
  enqueue(address: DocumentKey, reason: RecordingPointReason) {
    try {
      void this.capture(address, reason).catch(() => {});
    } catch (error) {
      this.problem = String(error);
    }
  }
  afterWrite(target: DocumentKey, receipt: string) {
    for (const address of new Set(
      this.openPublications()
        .filter((p) => p.address === target)
        .map((p) => p.address),
    ))
      this.enqueue(address, { kind: "afterWrite", receipt });
  }
  async list(address: DocumentKey) {
    await this.drain();
    const points: HistoryPoint[] = [];
    for (const id of this.reader.points.ids()) {
      const point = await this.run(this.reader.points.get(id));
      if (point.document === address && point.history) points.push(historyPointSchema.parse(point));
    }
    const unavailable: { point: string; instance: string; reason: string }[] = [];
    for (const point of points)
      for (const pose of point.history.poses) {
        try {
          const bindings = new Map(
            point.history.publications
              .filter((b) => b.instance === pose.instance)
              .map((b) => [canonicalJson([b.read, b.key]), b]),
          );
          if (!bindings.size) throw fail("This route was never published at this point");
          for (const binding of bindings.values())
            await this.publication(point.id, pose.instance, binding.read, binding.key);
        } catch (error) {
          unavailable.push({
            point: point.id,
            instance: pose.instance,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    return {
      points: points.sort((a, b) => b.at - a.at),
      unavailable,
      problem: this.stopped() ?? this.problem,
      capturing: Boolean(this.writer && !this.writer.capture.truncated()),
    };
  }
  async get(id: string) {
    await this.drain();
    return immutable(historyPointSchema.parse(await this.run(this.reader.points.get(id))));
  }
  async publication(id: string, instance: string, read: string, key?: string) {
    const point = await this.get(id);
    const candidates = point.history.publications.filter(
      (b) => b.instance === instance && b.read === read && (!key || b.key === key),
    );
    // Multiple subscriptions may publish the very same version. Distinct versions remain ambiguous.
    const bindings = [
      ...new Map(
        candidates.map((b) => [canonicalJson([b.key, b.version, b.evaluation]), b]),
      ).values(),
    ];
    if (bindings.length !== 1)
      throw fail(
        bindings.length
          ? "Ambiguous pane at this point"
          : "This pane was never published at this point",
      );
    const binding = bindings[0]!;
    const references = await this.run(
      recordingReadSetReferences(
        this.reader,
        point.document as RecordingPoint["document"],
        binding.inputs,
      ),
    );
    for (const taking of [...references.ids, binding.taking]) {
      let inRange = false;
      for (let cursor = point.takingRange.start; cursor < point.takingRange.end; cursor++)
        if (this.reader.takingAt(cursor)?.id === taking) {
          inRange = true;
          break;
        }
      if (!inRange) throw fail("Published Value lies outside this point's taking range");
    }
    const taking = this.reader.taking(binding.taking);
    if (!taking || taking.input.kind !== "publication" || taking.input.key !== binding.key)
      throw fail("Missing published Value");
    const scope = z
      .tuple([documentKeySchema, z.string(), z.string()])
      .parse(JSON.parse(taking.scope));
    if (scope[0] !== point.history.address || scope[1] !== instance || scope[2] !== read)
      throw fail("Published Value belongs to another document or pane");
    const raw = await this.run(this.reader.observation(taking));
    const publication = z
      .object({
        key: z.string(),
        version: z.number(),
        value: z.object({ evaluation: z.string(), inputs: z.string() }),
      })
      .passthrough()
      .parse(raw);
    if (
      publication.key !== binding.key ||
      publication.version !== binding.version ||
      publication.value.evaluation !== binding.evaluation ||
      publication.value.inputs !== binding.inputs
    )
      throw fail("Published Value reference differs from its point");
    await this.run(readSetRecords(this.reader, binding.inputs));
    const value = raw as Record<string, Schema.Json>;
    return {
      ...value,
      state: binding.state,
      reason: binding.reason,
      value: {
        ...(value.value as Record<string, Schema.Json>),
        freshness: binding.state === "current" ? "current" : "refresh-needed",
      },
    };
  }
  async work(id: string) {
    const point = await this.get(id);
    const found = new Map<string, z.infer<typeof recordedWorkSchema>>();
    const ambiguous = new Set<string>();
    for (const binding of [
      ...new Map(point.history.publications.map((b) => [b.inputs, b])).values(),
    ]) {
      const records = await this.run(readSetRecords(this.reader, binding.inputs));
      for (const record of records)
        for (const input of record.inputs) {
          if (input.input.kind !== "work") continue;
          const taking = this.reader.taking(input.takingId);
          if (!taking) throw fail("Missing recorded Work");
          const value = recordedWorkSchema.safeParse(
            await this.run(this.reader.observation(taking)),
          );
          if (!value.success) continue;
          const key = canonicalJson(value.data.handle.key);
          if (found.has(key) && canonicalJson(found.get(key)) !== canonicalJson(value.data))
            ambiguous.add(key);
          found.set(key, value.data);
        }
    }
    return [...found.entries()].filter(([key]) => !ambiguous.has(key)).map(([, value]) => value);
  }
  async close() {
    await this.drain();
  }
}
