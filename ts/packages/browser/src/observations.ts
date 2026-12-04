import type { Duplex } from "node:stream";
import { z } from "zod";
import type { ObservationEnd, ObservationRecord } from "./browser.ts";
import type { CdpClient } from "./cdp.ts";
import { BrowserError } from "./errors.ts";

interface Subscription {
  id: string;
  socket: Duplex;
  targetId: string;
  methods: string[];
  sessionId?: string;
  detached?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const targetSnapshot = z.object({ targetInfos: z.array(z.object({ targetId: z.string() })) });

export function keeperObservations(cdp: CdpClient) {
  const subscriptions = new Map<string, Subscription>();
  let connected = !cdp.disconnected.aborted;
  const detach = (sub: Subscription) => {
    if (sub.sessionId && !sub.detached && connected)
      void cdp
        .sendRaw("Target.detachFromTarget", { sessionId: sub.sessionId }, { timeoutMs: 1000 })
        .catch(() => {}); // A target or transport may disappear during retirement.
  };
  const frame = (sub: Subscription, record: ObservationRecord) =>
    JSON.stringify({ observationId: sub.id, record }) + "\n";
  const publish = (sub: Subscription, record: ObservationRecord) => {
    if (!sub.socket.destroyed) sub.socket.write(frame(sub, record));
  };
  const retire = (sub: Subscription, reason: ObservationEnd["reason"]) => {
    if (subscriptions.get(sub.id) !== sub) return;
    subscriptions.delete(sub.id);
    if (sub.timer) {
      clearTimeout(sub.timer);
      const end = { kind: "end", targetId: sub.targetId } as const;
      publish(
        sub,
        reason === "connection-lost"
          ? { ...end, reason, outcome: "unknown" }
          : {
              ...end,
              reason,
            },
      );
    }
    detach(sub);
  };
  const disconnected = () => {
    connected = false;
    for (const sub of subscriptions.values()) retire(sub, "connection-lost");
  };
  cdp.disconnected.addEventListener("abort", disconnected, { once: true });
  cdp.subscribe((event) => {
    if (!event.sessionId && event.method === "PeBrowser.connectionLost") {
      disconnected();
      return;
    }
    for (const sub of subscriptions.values()) {
      if (!sub.sessionId) continue;
      if (
        event.method === "Target.detachedFromTarget" &&
        event.params.sessionId === sub.sessionId
      ) {
        sub.detached = true;
        // A detach can also be requested by a privileged browser client. Check target existence.
        if (sub.timer) clearTimeout(sub.timer);
        void cdp
          .sendRaw("Target.getTargets", {}, { timeoutMs: 1000 })
          .then((result) => {
            const { targetInfos } = targetSnapshot.parse(result);
            retire(
              sub,
              targetInfos.some((target) => target.targetId === sub.targetId)
                ? "connection-lost"
                : "target-closed",
            );
          })
          .catch(() => retire(sub, "connection-lost"));
      } else if (
        sub.timer &&
        !sub.detached &&
        !sub.socket.destroyed &&
        sub.sessionId === event.sessionId &&
        (!sub.methods.length ||
          sub.methods.some(
            (method) => event.method === method || event.method.startsWith(method + "."),
          ))
      ) {
        const payload = frame(sub, {
          kind: "event",
          targetId: sub.targetId,
          method: event.method,
          params: event.params,
        });
        // Retire slow observations before their event queue can crowd out actor replies.
        if (sub.socket.writableLength + Buffer.byteLength(payload) > 4 * 1024 * 1024)
          retire(sub, "connection-lost");
        else sub.socket.write(payload);
      }
    }
  });

  return {
    async start(socket: Duplex, args: Record<string, unknown>, signal: AbortSignal) {
      const { observationId, targetId, methods = [], durationMs = 30_000, timeoutMs } = args;
      if (
        typeof observationId !== "string" ||
        !observationId ||
        typeof targetId !== "string" ||
        !targetId ||
        !Array.isArray(methods) ||
        !methods.every(
          (method) =>
            typeof method === "string" && /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)?$/.test(method),
        ) ||
        typeof durationMs !== "number" ||
        !Number.isFinite(durationMs) ||
        durationMs <= 0 ||
        durationMs > 2_147_483_647
      )
        throw new BrowserError(
          "InvalidOptions",
          "Invalid observation target, filters or duration",
          {
            outcome: "not-sent",
          },
        );
      if (subscriptions.has(observationId) || subscriptions.size >= 256)
        throw new BrowserError("ObservationBusy", "Cannot reserve an observation slot", {
          outcome: "not-sent",
        });
      const sub: Subscription = { id: observationId, socket, targetId, methods };
      const timeout = typeof timeoutMs === "number" ? timeoutMs : undefined;
      const requireActive = () => {
        if (
          !connected ||
          socket.destroyed ||
          signal.aborted ||
          sub.detached ||
          subscriptions.get(sub.id) !== sub
        )
          throw new BrowserError("ObservationInterrupted", "Observation ended before it was ready");
      };
      subscriptions.set(sub.id, sub);
      try {
        requireActive();
        // Hold a separate flattened CDP session so enables and detach belong to this observer.
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        sub.sessionId = sessionId;
        requireActive();
        const command = { sessionId, signal, timeoutMs: timeout };
        const domains = new Set(sub.methods.map((method) => method.split(".")[0]));
        if (!domains.size) await cdp.sendRaw("Target.getTargetInfo", { targetId }, command);
        for (const domain of domains) await cdp.sendRaw(`${domain}.enable`, {}, command);
        requireActive();
        sub.timer = setTimeout(() => retire(sub, "timeout"), durationMs);
        publish(sub, { kind: "ready", targetId });
      } catch (error) {
        // A socket can close before attach replies. The newly issued session still needs retiring.
        if (subscriptions.get(sub.id) === sub) retire(sub, "stopped");
        else detach(sub);
        throw error;
      }
    },
    stop(socket: Duplex, observationId: unknown) {
      const sub = typeof observationId === "string" ? subscriptions.get(observationId) : undefined;
      if (sub?.socket === socket) retire(sub, "stopped");
    },
    removeSocket(socket: Duplex) {
      for (const sub of subscriptions.values()) if (sub.socket === socket) retire(sub, "stopped");
    },
  };
}
