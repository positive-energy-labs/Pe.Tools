/**
 * Cleanroom protoui exploration route: Spatial 3D Lab, Corridor Routing Sandbox & Picture Substrate.
 * URL: `/proto-space-neon?variant=a|b|c|d`
 */
import { createFileRoute } from "@tanstack/react-router";
import { parseVariant, ProtoSpaceNeonShell, type SpaceVariant } from "#/proto/space-neon/shell";

export const Route = createFileRoute("/proto-space-neon")({
  validateSearch: (search: Record<string, unknown>): { variant: SpaceVariant } => ({
    variant: parseVariant(search.variant),
  }),
  component: ProtoSpaceNeonRoute,
});

function ProtoSpaceNeonRoute() {
  const { variant } = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <ProtoSpaceNeonShell
      variant={variant}
      onSelectVariant={(next) => {
        void navigate({
          search: (prev) => ({ ...prev, variant: next }),
          replace: true,
        });
      }}
    />
  );
}
