import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { MansWorkbenchShell } from "#/proto/mans-neon/MansWorkbenchShell";
import type { VariantId } from "#/proto/mans-neon/types";

function parseVariant(raw: unknown): VariantId {
  if (raw === "a" || raw === "b" || raw === "c" || raw === "d") return raw;
  return "a";
}

// Module-level singleton owner prevents R4Frame double-mounting from rendering two overlapping portals.
let activePortalOwner: symbol | null = null;
const ownerListeners = new Set<() => void>();

function notifyOwnerChange() {
  for (const listener of ownerListeners) listener();
}

function subscribeOwner(listener: () => void) {
  ownerListeners.add(listener);
  return () => {
    ownerListeners.delete(listener);
  };
}

function useSingletonPortalOwner(): boolean {
  const token = useMemo(() => Symbol("proto-mans-neon-owner"), []);

  useLayoutEffect(() => {
    if (activePortalOwner === null) {
      activePortalOwner = token;
      notifyOwnerChange();
    }
    return () => {
      if (activePortalOwner === token) {
        activePortalOwner = null;
        notifyOwnerChange();
      }
    };
  }, [token]);

  const owner = useSyncExternalStore(
    subscribeOwner,
    () => activePortalOwner,
    () => null,
  );

  // If the previous owner unmounted while this sibling is still alive, claim ownership immediately.
  useLayoutEffect(() => {
    if (owner === null) {
      activePortalOwner = token;
      notifyOwnerChange();
    }
  }, [owner, token]);

  return owner === token;
}

export const Route = createFileRoute("/proto-mans-neon")({
  validateSearch: (search: Record<string, unknown>): { variant: VariantId } => ({
    variant: parseVariant(search.variant),
  }),
  component: ProtoMansNeonRoute,
});

function ProtoMansNeonRoute() {
  const { variant } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const isOwner = useSingletonPortalOwner();

  const onSelectVariant = useCallback(
    (next: VariantId) => {
      void navigate({
        search: (prev) => ({ ...prev, variant: next }),
        replace: false,
      });
    },
    [navigate],
  );

  if (!isOwner) return null;

  return createPortal(
    <MansWorkbenchShell variant={variant} onSelectVariant={onSelectVariant} />,
    document.body,
  );
}
