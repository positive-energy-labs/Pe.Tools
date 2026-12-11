/**
 * Chromium-only platform attributes React 19.2 passes through at runtime but @types/react does not
 * declare yet. Browser policy (AGENTS.md): Chromium/WebView2 only, no polyfills. React 19 does not
 * synthesize `command`, `interest` or `loseinterest` events; attach those with addEventListener.
 */
import "react";

declare module "react" {
  interface HTMLAttributes<T> {
    /** Invoker Commands (Chromium 135): `show-popover`, `toggle-popover`, `show-modal`, or a custom `--name`. */
    command?: string;
    /** The id of the element the command targets. */
    commandfor?: string;
    /** Interest Invokers (Chromium 149): the id of the `popover="hint"` opened on hover/focus/long-press. */
    interestfor?: string;
    /** `focusgroup` (Chromium 150): arrow-key focus movement among the children. */
    focusgroup?: string;
  }
  interface DialogHTMLAttributes<T> extends HTMLAttributes<T> {
    /** `<dialog closedby>` (Chromium 134): `any` | `closerequest` | `none`. */
    closedby?: "any" | "closerequest" | "none";
  }
}
