/** /find — bare One Find for Pe.App's pre-warmed overlay: no frame, no URL state (frame/find.tsx). */
import { createFileRoute } from "@tanstack/react-router";
import { BareFind } from "#/frame/one-find";

export const Route = createFileRoute("/find")({ component: BareFind });
