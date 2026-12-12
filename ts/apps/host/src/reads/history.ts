import { randomUUID } from "node:crypto";
import {
  canonicalRouteInput as canonicalJson,
  historyPointSchema,
  historyPoseSchema,
  type Caller,
  type DocumentKey,
  type FeedDep,
  type HistoryBinding,
  type HistoryPoint,
  type HistoryPose,
  type RecordingPointReason,
  type StatelessRead,
  type recordedWorkSchema,
} from "@pe/host-contracts/agent";
import type { RecordingReader, RecordingWriter } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { immutable } from "@pe/host-internal/reads/evaluator";
import type { Effect } from "effect";
import type { z } from "zod";

const fail = (message: string) =>
  new InvalidRead({ message, status: 409, problem: "history.unavailable" });

export function localHistory(caller: Caller) {
  if (caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via)))
    return;
  throw new InvalidRead({
    message: "History is local; sharing a checkpoint needs explicit publication",
    status: 403,
    problem: "history.local-only",
  });
}

type Published = {
  readonly binding: HistoryBinding;
  readonly pose: HistoryPose;
  readonly address: DocumentKey;
  readonly seq: number;
  readonly deps: readonly FeedDep[];
  readonly answer: StatelessRead;
};

/** One answer a Page took, as History keeps it. */
export type Answered = {
  read: string;
  key: string;
  inputs: string;
  answer: StatelessRead;
};

interface StoredCheckpoint {
  readonly point: HistoryPoint;
  readonly answers: ReadonlyMap<string, StatelessRead>;
  readonly work: ReadonlyArray<z.infer<typeof recordedWorkSchema>>;
}

/**
 * Standalone off-path History adapter for legacy HTTP routes until Wave 4 wires routes directly
 * to `@pe/host-core/history` `CheckpointHistory`. Holds zero ADR 0031 recording/read-set scaffolding.
 */
export class History {
  private readonly published = new Map<string, Published>();
  private readonly poses = new Map<string, HistoryPose>();
  private readonly checkpoints = new Map<string, StoredCheckpoint>();
  private readonly synced = new Set<string>();
  private pending: Promise<unknown> = Promise.resolve();
  private problem: string | null = null;
  private seq = 0;

  constructor(
    _reader?: RecordingReader,
    _run?: <A>(effect: Effect.Effect<A, InvalidRead>) => Promise<A>,
    private readonly writer?: RecordingWriter,
    private readonly moved: (seq: number, deps: readonly FeedDep[]) => boolean = () => false,
  ) {}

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
  }

  async record(
    { read, key, inputs, answer }: Answered,
    pose: HistoryPose,
    address: DocumentKey,
  ): Promise<() => void> {
    if (!this.writer) return () => {};
    const takingId = randomUUID();
    const kept: Published = immutable({
      address,
      pose,
      seq: answer.seq,
      deps: answer.deps,
      answer,
      binding: {
        instance: pose.instance,
        read,
        key,
        evaluation: answer.evaluation,
        inputs,
        taking: takingId,
        state: "current",
      },
    });
    return () => {
      for (const [id, held] of this.published) {
        if (
          held.address === address &&
          held.pose.instance === pose.instance &&
          held.binding.read === read
        ) {
          this.published.delete(id);
        }
      }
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
    if (!this.answered(address).some((p) => p.pose.instance === pose.instance)) {
      throw fail("No host read for this Page");
    }
    this.poses.set(canonicalJson([address, pose.instance]), immutable(pose));
  }

  capture(address: DocumentKey, reason: RecordingPointReason = { kind: "captured" }) {
    if (!this.writer) throw fail("History capture is off");
    const write = this.pending.then(async () => {
      const slots = this.answered(address);
      if (!slots.length) throw fail("No read Values for this document");
      const end = ++this.seq;
      const point = historyPointSchema.parse({
        id: randomUUID(),
        document: address,
        at: Date.now(),
        takingRange: { start: 0, end },
        reason,
        history: {
          address,
          poses: [...new Set(slots.map((p) => p.pose.instance))].map(
            (instance) => this.poses.get(canonicalJson([address, instance]))!,
          ),
          publications: slots.map((p) => p.binding),
        },
      });
      const answers = new Map<string, StatelessRead>();
      for (const slot of slots) {
        answers.set(
          canonicalJson([slot.binding.instance, slot.binding.read, slot.binding.key]),
          slot.answer,
        );
      }
      this.checkpoints.set(point.id, { point, answers, work: [] });
      this.problem = null;
      return point;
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
    const points = [...this.checkpoints.values()]
      .map((entry) => entry.point)
      .filter((point) => point.document === address)
      .sort((a, b) => b.at - a.at);
    return {
      points,
      unavailable: [] as { point: string; instance: string; reason: string }[],
      problem: this.problem,
      capturing: Boolean(this.writer),
    };
  }

  async get(id: string) {
    await this.drain();
    const entry = this.checkpoints.get(id);
    if (!entry) throw fail("Checkpoint not found");
    return immutable(entry.point);
  }

  async publication(id: string, instance: string, read: string, key?: string) {
    await this.drain();
    const entry = this.checkpoints.get(id);
    if (!entry) throw fail("Checkpoint not found");
    const candidates = entry.point.history.publications.filter(
      (b) => b.instance === instance && b.read === read && (!key || b.key === key),
    );
    const bindings = [
      ...new Map(candidates.map((b) => [canonicalJson([b.key, b.evaluation]), b])).values(),
    ];
    if (bindings.length !== 1) {
      throw fail(
        bindings.length
          ? "Ambiguous pane at this point"
          : "This pane was never published at this point",
      );
    }
    const binding = bindings[0]!;
    const answer = entry.answers.get(canonicalJson([instance, read, binding.key]));
    if (!answer) throw fail("Missing published Value");
    return answer;
  }

  async work(id: string) {
    await this.drain();
    const entry = this.checkpoints.get(id);
    if (!entry) throw fail("Checkpoint not found");
    return [...entry.work];
  }

  async close() {
    await this.drain();
  }
}
