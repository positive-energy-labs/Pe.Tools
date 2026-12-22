// FOOTGUN: React 19.2 passes Chromium attributes through at runtime even when its type declarations reject them.
import "react";

declare module "react" {
  interface HTMLAttributes<T> {
    command?: string;
    commandfor?: string;
    interestfor?: string;
    focusgroup?: string;
  }
  interface DialogHTMLAttributes<T> extends HTMLAttributes<T> {
    closedby?: "any" | "closerequest" | "none";
  }
}
