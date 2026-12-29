export { connectCdp } from "./cdp.ts";
export type { CdpClient, CdpEvent, CdpTarget, CommandOptions, ConnectOptions } from "./cdp.ts";
export {
  activeEndpoint,
  browserHome,
  DAILY_BROWSER_KINDS,
  dailyUserDataDirs,
  defaultChromeProfile,
  defaultDownloadDir,
  defaultPersistentProfile,
  discoverDailyDebugEndpoint,
  findBrowserExecutable,
  isDailyBrowserKind,
  isDailyUserDataDir,
} from "./discover.ts";
export type { DailyBrowserKind } from "./discover.ts";
export { captureDownload } from "./download.ts";
export type { DownloadOptions, DownloadResult } from "./download.ts";
export { BrowserError, errnoCode } from "./errors.ts";
export type { BrowserErrorContext, BrowserOutcome } from "./errors.ts";
export { describeTarget, gestures } from "./gestures.ts";
export type {
  BlockedReason,
  GestureOptions,
  GesturePage,
  GestureRect,
  GestureResult,
  GestureTarget,
  Gestures,
  UploadResult,
} from "./gestures.ts";
export { formatProtocolHelp, getBrowserEndpoint, getProtocol, getTargets } from "./protocol.ts";
export { resolveRevitBrowserEndpoint, revitSessionEndpoint } from "./revit-session.ts";
export {
  assertValidSessionId,
  attachBrowser,
  connectBrowser,
  isInternalUiTarget,
  listBrowsers,
  openBrowser,
} from "./session.ts";
export type {
  ActiveTabInfo,
  AttachBrowserOptions,
  BrowserObservation,
  BrowserPage,
  BrowserSession,
  ObservationEnd,
  ObservationRecord,
  ObserveOptions,
  OpenBrowserOptions,
  SessionInfo,
  Viewport,
} from "./session.ts";
export { snapshotPage } from "./snapshot.ts";
export type {
  SnapshotOptions,
  SnapshotRef,
  SnapshotResult,
  TextOptions,
  TextResult,
} from "./snapshot.ts";
