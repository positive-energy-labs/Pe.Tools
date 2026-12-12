/**
 * `@pe/ui/tactile`: the one facade over `@ui-sdk/react` and `@ui-sdk/core` (ADR 0070). Products
 * and the app import these controls from here, never from `@ui-sdk/*`, so the SDK's pre-1.0 churn
 * stops at this folder.
 *
 * Two rules hold for everything exported here:
 * - Overlays open in place in the browser's top layer (no portal to `<body>`), so an open popover,
 *   menu or drawer is still a DOM descendant of the surface that rendered it and DOM-scoped
 *   attention (`host.contains(node)`) reaches inside it.
 * - Controls are controlled: value in, callback out. Host Work is the one writable state plane,
 *   so the SDK's client-side undo history (`createHistory`) is never imported or re-exported.
 */
import "@ui-sdk/core/layer.css";
import "./tactile.css";
// The one overlay stack counts tactile layers beside the platform's and orders Escape across both.
import "../overlay/layers.ts";

export * from "./popover.tsx";
export * from "./dialog.tsx";
export * from "./combobox.tsx";
export * from "./menu.tsx";
export { Slider } from "./slider.tsx";
export { Sortable } from "./sortable.tsx";
