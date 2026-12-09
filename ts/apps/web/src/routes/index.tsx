import { createFileRoute } from "@tanstack/react-router";

/** Home: Pea's dock is the page (frame/r4.tsx), so the address itself draws nothing. */
export const Route = createFileRoute("/")({ component: () => null });
