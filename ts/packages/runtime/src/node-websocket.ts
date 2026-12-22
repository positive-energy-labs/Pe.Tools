import WebSocket from "ws";

export function observedNodeWebSocket(role: string, incomingPeer?: string): typeof WebSocket {
  return new Proxy(WebSocket, {
    construct(target, args, newTarget) {
      const peer = args[0] === null ? incomingPeer : new URL(args[0]).origin;
      const socket: WebSocket = Reflect.construct(target, args, newTarget);
      socket.on("error", (error) => {
        console.warn("WebSocket connection failed", {
          socket: role,
          peer,
          error: error.message,
        });
      });
      return socket;
    },
  });
}

export type WebSocketFrame = WebSocket.RawData;
