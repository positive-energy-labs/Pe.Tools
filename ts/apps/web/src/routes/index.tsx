import { createFileRoute } from "@tanstack/react-router";
import { routeFile } from "../shell/route-file";
export const Route = createFileRoute("/")({ ...routeFile("home"), component: () => null });
