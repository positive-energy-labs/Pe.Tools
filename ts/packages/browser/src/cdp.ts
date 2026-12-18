import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping.js";
import { observedNodeWebSocket, type WebSocketFrame } from "@pe/runtime/node-websocket";
import { BrowserError } from "./errors.ts";
import { evaluator, type Evaluation } from "./evaluate.ts";

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

export interface CommandOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

export interface ConnectOptions {
  timeoutMs?: number;
  /** Cancels acquisition only. Commands have their own cancellation signal. */
  signal?: AbortSignal;
}

export interface CdpClient extends Evaluation {
  /** Aborts when the CDP transport closes. */
  readonly disconnected: AbortSignal;
  send<M extends keyof ProtocolMapping.Commands>(
    method: M,
    ...params: ProtocolMapping.Commands[M]["paramsType"]
  ): Promise<ProtocolMapping.Commands[M]["returnType"]>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    options?: CommandOptions,
  ): Promise<unknown>;
  subscribe(listener: (event: CdpEvent) => void): () => void;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT = 30_000;
const MAX_FRAME = 256 * 1024 * 1024;
const BrowserCdpSocket = observedNodeWebSocket("Browser CDP");
const PageCdpSocket = observedNodeWebSocket("Page CDP");

function deadline(value = DEFAULT_TIMEOUT): number {
  if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
    throw new BrowserError("InvalidArgument", "timeoutMs must be positive and at most 2147483647", {
      outcome: "not-sent",
    });
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Pending {
  method: string;
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (error: BrowserError) => void;
  cleanup: () => void;
}

export function connectCdp(endpoint: string, options: ConnectOptions = {}): Promise<CdpClient> {
  const timeoutMs = deadline(options.timeoutMs);
  const context = { endpoint };
  if (options.signal?.aborted) {
    return Promise.reject(
      new BrowserError("Aborted", "CDP connection cancelled before opening", {
        ...context,
        outcome: "not-sent",
        cause: options.signal.reason,
      }),
    );
  }

  let closed: BrowserError | undefined;
  let ready = false;
  let nextId = 0;
  let socketClose: (() => void) | undefined;
  let socketWrite: ((payload: string) => void) | undefined;
  const disconnected = new AbortController();
  const pending = new Map<number, Pending>();
  const listeners = new Set<(event: CdpEvent) => void>();
  const detached = new Set<string>();
  let resolveConnection!: (client: CdpClient) => void;
  let rejectConnection!: (error: BrowserError) => void;
  const connected = new Promise<CdpClient>((resolve, reject) => {
    resolveConnection = resolve;
    rejectConnection = reject;
  });

  const finish = (id: number, error?: BrowserError, value?: unknown) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    call.cleanup();
    if (error) call.reject(error);
    else call.resolve(value);
  };

  const cleanupAcquisition = () => {
    clearTimeout(connectionTimer);
    options.signal?.removeEventListener("abort", abortConnection);
  };

  const shutdown = (error: BrowserError) => {
    if (closed) return;
    closed = error;
    disconnected.abort(error);
    cleanupAcquisition();
    listeners.clear();
    for (const [id, call] of pending) {
      finish(
        id,
        new BrowserError(error.code, error.message, {
          ...context,
          method: call.method,
          requestId: id,
          sessionId: call.sessionId,
          outcome: "unknown",
          cause: error,
        }),
      );
    }
    if (!ready) rejectConnection(error);
    socketClose?.();
  };

  const failedTransport = (cause: unknown) =>
    shutdown(
      new BrowserError(
        ready ? "Disconnected" : "ConnectionFailed",
        ready ? "CDP transport disconnected" : "CDP connection failed",
        { ...context, cause, outcome: "not-sent" },
      ),
    );

  const receive = (text: string) => {
    if (closed) return;
    try {
      const message: unknown = JSON.parse(text);
      if (!isObject(message)) throw new Error("Expected a CDP object");
      if ("id" in message) {
        if (!Number.isSafeInteger(message.id)) throw new Error("Invalid CDP response id");
        const id = message.id as number;
        const call = pending.get(id);
        if (!call) return;
        if (message.sessionId !== call.sessionId)
          throw new Error("CDP response session does not match request");
        if ("error" in message) {
          if (
            !isObject(message.error) ||
            typeof message.error.message !== "string" ||
            typeof message.error.code !== "number"
          ) {
            throw new Error("Malformed CDP protocol error");
          }
          finish(
            id,
            new BrowserError("ProtocolError", message.error.message, {
              ...context,
              method: call.method,
              requestId: id,
              sessionId: call.sessionId,
              outcome: "rejected",
              protocolCode: message.error.code,
              data: message.error.data,
            }),
          );
        } else if ("result" in message) {
          finish(id, undefined, message.result);
        } else {
          throw new Error("CDP response has neither result nor error");
        }
        return;
      }
      if (
        typeof message.method !== "string" ||
        (message.params !== undefined && !isObject(message.params)) ||
        (message.sessionId !== undefined && typeof message.sessionId !== "string")
      ) {
        throw new Error("Malformed CDP event");
      }
      const event: CdpEvent = {
        method: message.method,
        params: (message.params ?? {}) as Record<string, unknown>,
        ...(typeof message.sessionId === "string" ? { sessionId: message.sessionId } : {}),
      };
      if (
        event.method === "Target.detachedFromTarget" &&
        typeof event.params.sessionId === "string"
      ) {
        const sessionId = event.params.sessionId;
        detached.add(sessionId);
        for (const [id, call] of pending) {
          if (call.sessionId === sessionId) {
            finish(
              id,
              new BrowserError("Disconnected", "CDP target session detached", {
                ...context,
                method: call.method,
                requestId: id,
                sessionId,
                outcome: "unknown",
              }),
            );
          }
        }
      }
      for (const listener of Array.from(listeners)) {
        if (!listeners.has(listener)) continue;
        try {
          void Promise.resolve(listener(event)).catch((error) => {
            console.error("cdp: listener rejected", error);
          });
        } catch (error) {
          console.warn("cdp: listener threw", error);
        }
      }
    } catch (cause) {
      shutdown(
        new BrowserError("InvalidResponse", "Invalid CDP message", {
          ...context,
          cause,
          outcome: "unknown",
        }),
      );
    }
  };

  const sendRaw: CdpClient["sendRaw"] = async (method, params = {}, command = {}) => {
    const commandContext = {
      ...context,
      method,
      sessionId: command.sessionId,
      outcome: "not-sent" as const,
    };
    if (closed)
      throw new BrowserError("Closed", "CDP client is closed", {
        ...commandContext,
        cause: closed,
      });
    if (command.signal?.aborted)
      throw new BrowserError("Aborted", "CDP command cancelled before sending", {
        ...commandContext,
        cause: command.signal.reason,
      });
    if (
      typeof method !== "string" ||
      !method.trim() ||
      !isObject(params) ||
      (command.sessionId !== undefined &&
        (typeof command.sessionId !== "string" || !command.sessionId))
    ) {
      throw new BrowserError(
        "InvalidArgument",
        "Expected a CDP method, object params and optional session id",
        commandContext,
      );
    }
    if (command.sessionId && detached.has(command.sessionId)) {
      throw new BrowserError("Disconnected", "CDP target session is detached", commandContext);
    }
    const timeout = deadline(command.timeoutMs);
    const id = ++nextId;
    let payload: string;
    try {
      payload = JSON.stringify({
        id,
        method,
        params,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
      });
    } catch (cause) {
      throw new BrowserError("InvalidArgument", "CDP parameters are not JSON serializable", {
        ...commandContext,
        cause,
      });
    }
    if (closed)
      throw new BrowserError("Closed", "CDP client closed before sending", commandContext);
    if (command.signal?.aborted)
      throw new BrowserError("Aborted", "CDP command cancelled before sending", commandContext);
    return new Promise((resolve, reject) => {
      const cancel = () =>
        finish(
          id,
          new BrowserError("Aborted", "CDP command cancelled; browser outcome is unknown", {
            ...commandContext,
            requestId: id,
            outcome: "unknown",
            cause: command.signal?.reason,
          }),
        );
      const timer = setTimeout(
        () =>
          finish(
            id,
            new BrowserError(
              "Timeout",
              "CDP command deadline expired; browser outcome is unknown",
              {
                ...commandContext,
                requestId: id,
                outcome: "unknown",
              },
            ),
          ),
        timeout,
      );
      pending.set(id, {
        method,
        sessionId: command.sessionId,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          command.signal?.removeEventListener("abort", cancel);
        },
      });
      command.signal?.addEventListener("abort", cancel, { once: true });
      try {
        socketWrite?.(payload);
      } catch (cause) {
        failedTransport(cause);
      }
    });
  };

  const client: CdpClient = {
    disconnected: disconnected.signal,
    async send<M extends keyof ProtocolMapping.Commands>(
      method: M,
      ...params: ProtocolMapping.Commands[M]["paramsType"]
    ): Promise<ProtocolMapping.Commands[M]["returnType"]> {
      return (await sendRaw(
        method,
        params[0] as Record<string, unknown> | undefined,
      )) as ProtocolMapping.Commands[M]["returnType"];
    },
    sendRaw,
    evaluate: evaluator(sendRaw),
    subscribe: (listener) => {
      if (closed)
        throw new BrowserError("Closed", "Cannot subscribe to a closed CDP client", {
          ...context,
          outcome: "not-sent",
        });
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: async () =>
      shutdown(
        new BrowserError("Closed", "CDP client closed", { ...context, outcome: "not-sent" }),
      ),
  };

  const opened = () => {
    if (closed) return;
    ready = true;
    cleanupAcquisition();
    resolveConnection(client);
  };
  const abortConnection = () =>
    shutdown(
      new BrowserError("Aborted", "CDP connection cancelled", {
        ...context,
        outcome: "not-sent",
        cause: options.signal?.reason,
      }),
    );
  const connectionTimer = setTimeout(
    () =>
      shutdown(
        new BrowserError("Timeout", "CDP connection deadline expired", {
          ...context,
          outcome: "not-sent",
        }),
      ),
    timeoutMs,
  );
  options.signal?.addEventListener("abort", abortConnection, { once: true });

  try {
    const url = new URL(endpoint);
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Expected a ws:// or wss:// CDP URL without credentials");
    }
    const CdpSocket = url.pathname.startsWith("/devtools/page/") ? PageCdpSocket : BrowserCdpSocket;
    const socket = new CdpSocket(url, {
      handshakeTimeout: timeoutMs,
      maxPayload: MAX_FRAME,
      perMessageDeflate: false,
    });
    const onMessage = (data: WebSocketFrame, binary: boolean) => {
      if (binary) {
        shutdown(
          new BrowserError("InvalidResponse", "CDP WebSocket frame must be text", {
            ...context,
            outcome: "unknown",
          }),
        );
        return;
      }
      const bytes = Buffer.isBuffer(data)
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.concat(data);
      receive(bytes.toString("utf8"));
    };
    socket.once("open", opened);
    socket.on("message", onMessage);
    socket.on("error", failedTransport);
    socket.once("close", failedTransport);
    socketWrite = (payload) =>
      socket.send(payload, (error) => {
        if (error) failedTransport(error);
      });
    socketClose = () => {
      socket.removeListener("open", opened);
      socket.removeListener("message", onMessage);
      socket.removeListener("close", failedTransport);
      socket.once("close", () => socket.removeListener("error", failedTransport));
      socket.terminate();
    };
  } catch (cause) {
    failedTransport(cause);
  }
  return connected;
}
