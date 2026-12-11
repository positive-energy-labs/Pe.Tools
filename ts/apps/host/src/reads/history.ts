import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { z } from "zod";
import {
  statelessReadResponse,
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
import type { FeedDep, StatelessRead } from "@pe/host-contracts/agent";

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
  binding: HistoryBinding;
  pose: HistoryPose;
  address: DocumentKey;
  seq: number;
  deps: readonly FeedDep[];
};
/** One answer a Page took, as History keeps it: the read, its args' key and its read set. */
export type Answered = {
  read: string;
  key: string;
  inputs: string;
  answer: StatelessRead;
};

/** Off-path History capture: reads answer live first, then persist FIFO onto cache.db. */
export class History {
  /** The last answer of each `(read, args, document)`, the latest per pane only. */
  private readonly published = new Map<string, Published>();
  private readonly poses = new Map<string, HistoryPose>();
  private readonly synced = new Set<string>();
  private pending: Promise<unknown> = Promise.resolve();
  private problem: string | null = null;
  constructor(
    private readonly reader: RecordingReader,
    private readonly run: <A>(effect: Effect.Effect<A, InvalidRead>) => Promise<A>,
    private readonly writer?: RecordingWriter,
    /** A fact after `seq` named one of `deps`: the kept answer is no longer current. */
    private readonly moved: (seq: number, deps: readonly FeedDep[]) => boolean = () => false,
  ) {}

  /** Queue publication persistence off the live read path in FIFO order. */
  enqueueRecord(
    answered: Answered,
    pose: HistoryPose,
    address: DocumentKey,
    prepare?: () => Promise<void>,
  ): void {
    const step = this.pending.then(async () => {
      try {
        await prepare?.();
        const commit = await this.record(answered, pose, address);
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
    { read, key, inputs, answer }: Answered,
    pose: HistoryPose,
    address: DocumentKey,
  ): Promise<() => void> {
    if (!this.writer || this.writer.capture.truncated()) return () => {};
    await this.run(recordingReadSetReferences(this.reader, address, inputs));
    const taking = await this.run(
      this.writer.append(
        {
          input: { kind: "publication", key },
          scope: canonicalJson([address, pose.instance, read]),
          outputVersion: "stateless-read-1",
        },
        { kind: "observed", value: json(answer) },
      ),
    );
    const kept: Published = immutable({
      address,
      pose,
      seq: answer.seq,
      deps: answer.deps,
      binding: {
        instance: pose.instance,
        read,
        key,
        evaluation: answer.evaluation,
        inputs,
        taking: taking.id,
        state: "current",
      },
    });
    return () => {
      // One pane holds one answer: a newer read of the same pane replaces whatever args it had.
      for (const [id, held] of this.published)
        if (
          held.address === address &&
          held.pose.instance === pose.instance &&
          held.binding.read === read
        )
          this.published.delete(id);
      this.published.set(canonicalJson([read, key, address]), kept);
      this.poses.set(canonicalJson([address, pose.instance]), pose);
      const basis = canonicalJson([
        address,
        answer.deps.filter((dep) => dep.startsWith("document:")),
      ]);
      if (!this.synced.has(basis)) {
        this.synced.add(basis);
        this.enqueue(address, { kind: "synced" });
      }
    };
  }

  /** What each pane of `address` last answered, with whether a later fact moved it. */
  private answered(address?: DocumentKey) {
    return [...this.published.values()]
      .filter((p) => address === undefined || p.address === address)
      .map((p) => ({
        ...p,
        binding: {
          ...p.binding,
          ...(this.moved(p.seq, p.deps) && {
            state: "refresh-needed" as const,
            reason: "A later change moved this read",
          }),
        },
      }));
  }

  async pose(address: DocumentKey, raw: unknown) {
    if (!this.writer) throw fail("History capture is off");
    await this.drain();
    const pose = historyPoseSchema.parse(raw);
    if (!this.answered(address).some((p) => p.pose.instance === pose.instance))
      throw fail("No host read for this Page");
    this.poses.set(canonicalJson([address, pose.instance]), immutable(pose));
  }

  /** Snapshot the ledger now, before queued IO can observe a later publication. */
  private snapshot(address: DocumentKey, reason: RecordingPointReason): RecordingPoint {
    if (!this.writer) throw fail("History capture is off");
    if (this.writer.capture.truncated()) throw fail("History storage is full or unavailable");
    // An explicit capture keeps the last recorded evidence of each pane; it runs no read.
    const slots = this.answered(address);
    if (!slots.length) throw fail("No read Values for this document");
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
        publications: slots.map((p) => p.binding),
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
    if (this.answered(target).length) this.enqueue(target, { kind: "afterWrite", receipt });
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
    // Equal answers are one answer. Distinct answers of one pane remain ambiguous.
    const bindings = [
      ...new Map(candidates.map((b) => [canonicalJson([b.key, b.evaluation]), b])).values(),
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
    const answer = statelessReadResponse(z.unknown()).parse(raw);
    if (answer.evaluation !== binding.evaluation)
      throw fail("Read Value reference differs from its point");
    await this.run(readSetRecords(this.reader, binding.inputs));
    return answer;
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
