import { createFileRoute } from "@tanstack/react-router";
import { ProtoGallery2Mount } from "#/proto/gallery-2/index";

export const Route = createFileRoute("/proto-gallery-2")({
  component: ProtoGallery2Mount,
});
