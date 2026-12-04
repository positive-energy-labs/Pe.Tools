export { connectCdp, connectCdpEffect, sendCdpEffect, subscribeCdpEffect } from "./cdp.ts";
export type {
  CdpClient,
  CdpEvent,
  CdpTarget,
  CommandOptions,
  ConnectOptions,
  PipeEndpoint,
} from "./cdp.ts";
export { getTargets, getBrowserEndpoint, getProtocol, formatProtocolHelp } from "./protocol.ts";
export { BrowserError } from "./errors.ts";
export { prepareWindowsProcessGuardian } from "./native-guardian.ts";
export type { BrowserErrorContext, BrowserOutcome } from "./errors.ts";
export { openBrowser, attachBrowser, connectBrowser, listBrowsers } from "./browser.ts";
export type {
  OpenBrowserOptions,
  AttachBrowserOptions,
  BrowserSession,
  BrowserPage,
  BrowserObservation,
  ObserveOptions,
  ObservationRecord,
  ObservationEnd,
  SessionInfo,
  Viewport,
} from "./browser.ts";
export { gestures, describeTarget } from "./gestures.ts";
export { evaluator } from "./evaluate.ts";
export type {
  BlockedReason,
  GestureOptions,
  GesturePage,
  GestureRect,
  GestureResult,
  GestureTarget,
  Gestures,
} from "./gestures.ts";
