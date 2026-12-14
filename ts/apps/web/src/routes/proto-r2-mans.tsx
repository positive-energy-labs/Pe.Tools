import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { R2MansShell } from "#/proto/r2-mans/Shell";
import type { ProjectId, ViewId } from "#/proto/r2-mans/types";

function parseView(raw: unknown): ViewId {
  if (raw === "select" || raw === "balance" || raw === "reconcile" || raw === "issue") {
    return raw;
  }
  return "select";
}

function parseProject(raw: unknown): ProjectId | undefined {
  if (raw === "chadds" || raw === "osuri" || raw === "cleremont") {
    return raw;
  }
  return undefined;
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
  const token = useMemo(() => Symbol("proto-r2-mans-owner"), []);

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

  useLayoutEffect(() => {
    if (owner === null) {
      activePortalOwner = token;
      notifyOwnerChange();
    }
  }, [owner, token]);

  return owner === token;
}

export const Route = createFileRoute("/proto-r2-mans")({
  validateSearch: (search: Record<string, unknown>): { view: ViewId; project?: ProjectId } => {
    const project = parseProject(search.project);
    return project ? { view: parseView(search.view), project } : { view: parseView(search.view) };
  },
  component: ProtoR2MansRoute,
});

function ProtoR2MansRoute() {
  const { view, project } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const isOwner = useSingletonPortalOwner();

  const onSelectView = useCallback(
    (next: ViewId) => {
      void navigate({
        search: (prev) => ({ ...prev, view: next }),
        replace: false,
      });
    },
    [navigate],
  );

  if (!isOwner) return null;

  return createPortal(
    <R2MansShell view={view} onSelectView={onSelectView} initialProject={project} />,
    document.body,
  );
}
