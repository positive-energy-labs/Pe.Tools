import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { Loading } from "@pe/ui/pane";

const Gallery = lazy(() =>
  import("#/proto/gallery/index").then((m) => ({ default: m.ProtoGallery })),
);

export const Route = createFileRoute("/proto-gallery")({
  component: ProtoGalleryRoute,
});

function ProtoGalleryRoute() {
  return (
    <Suspense fallback={<Loading what="Loading cleanroom gallery…" />}>
      <Gallery />
    </Suspense>
  );
}
