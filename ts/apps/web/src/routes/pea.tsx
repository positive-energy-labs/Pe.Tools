import { createFileRoute } from "@tanstack/react-router";

/** Pea's own address: the frame's dock draws the conversation (frame/r4.tsx), the address nothing. */
export const Route = createFileRoute("/pea")({ component: () => null });
