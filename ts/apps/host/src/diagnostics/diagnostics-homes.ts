import type { DesktopHostConfigValue } from "../desktop-config.ts";

/**
 * Retained no-op hook for `content-roots.ts`: the sidecar engine that previously populated the
 * diagnostics homes manifest was deleted when Pe moved onto the single-server plugin.
 */
export function refreshDiagnosticFirmHome(_config?: Pick<DesktopHostConfigValue, "stateTree">) {}
