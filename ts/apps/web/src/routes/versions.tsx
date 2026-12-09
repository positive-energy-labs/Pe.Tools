import { createFileRoute } from "@tanstack/react-router";
import { PlainRoute } from "#/route/plain-route";
import { VersionsDrawing } from "#/versions/drawing";

export const Route = createFileRoute("/versions")({ component: Versions });

function Versions() {
  return <PlainRoute route="versions" panes={{ versions: { node: <VersionsDrawing /> } }} />;
}
