import { createFileRoute } from "@tanstack/react-router";
import { SheetRoute } from "./sheet";
export const Route = createFileRoute("/schedules")({ component: SheetRoute });
