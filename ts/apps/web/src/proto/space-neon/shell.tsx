/**
 * Singleton full-stage portal host and URL-synced dev variant switcher for `/proto-space-neon`.
 * Guarantees `roots === 1` even when `R4Frame` double-mounts unregistered prototype routes.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { VariantACorridorSandbox } from "./variant-a-corridor";
import { VariantBProvingLab } from "./variant-b-proving";
import { VariantCPictureStudio } from "./variant-c-pictures";
import { VariantDSpatialObservatory } from "./variant-d-observatory";
import "./space-neon.css";

export type SpaceVariant = "a" | "b" | "c" | "d";

export const VARIANT_META: readonly {
  readonly id: SpaceVariant;
  readonly key: string;
  readonly name: string;
}[] = [
  { id: "a", key: "A", name: "Corridor Sandbox" },
  { id: "b", key: "B", name: "Perf & Proof Lab" },
  { id: "c", key: "C", name: "Picture Studio" },
  { id: "d", key: "D", name: "Spatial Observatory" },
];

export function parseVariant(raw: unknown): SpaceVariant {
  if (raw === "b" || raw === "c" || raw === "d") return raw;
  return "a";
}

// Module-level singleton owner coordinator so R4Frame double-mounting never renders two portals.
let activeOwner: symbol | null = null;
const waiters = new Set<() => void>();

function useSingletonPortalOwner(): boolean {
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol("proto-space-neon-owner");
  const token = tokenRef.current;
  const [owned, setOwned] = useState(false);

  useLayoutEffect(() => {
    const tryClaim = () => {
      if (activeOwner === null || activeOwner === token) {
        activeOwner = token;
        setOwned(true);
      } else {
        setOwned(false);
      }
    };
    tryClaim();
    waiters.add(tryClaim);
    return () => {
      waiters.delete(tryClaim);
      if (activeOwner === token) {
        activeOwner = null;
        for (const fn of waiters) fn();
      }
    };
  }, [token]);

  return owned;
}

export function ProtoSpaceNeonShell(props: {
  variant: SpaceVariant;
  onSelectVariant: (next: SpaceVariant) => void;
}) {
  const isOwner = useSingletonPortalOwner();

  // Arrow-key variant cycling (disabled while typing in inputs, per protoui/SKILL.md)
  useEffect(() => {
    if (!isOwner) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const idx = VARIANT_META.findIndex((v) => v.id === props.variant);
        const delta = e.key === "ArrowRight" ? 1 : -1;
        const next = VARIANT_META[(idx + delta + VARIANT_META.length) % VARIANT_META.length]!;
        e.preventDefault();
        props.onSelectVariant(next.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOwner, props.variant, props.onSelectVariant]);

  if (!isOwner) return null;

  return createPortal(
    <div
      data-proto-space-neon-root="true"
      data-variant={props.variant}
      data-ground="page"
      className="sn-portal-root"
    >
      <div className="sn-workspace-stage">
        {props.variant === "a" && <VariantACorridorSandbox />}
        {props.variant === "b" && <VariantBProvingLab />}
        {props.variant === "c" && <VariantCPictureStudio />}
        {props.variant === "d" && <VariantDSpatialObservatory />}
      </div>

      {/* Compact fixed bottom-center dev-only variant switcher pill */}
      <nav
        className="sn-variant-switcher"
        aria-label="Prototype variant switcher"
        data-proto-switcher="true"
      >
        {VARIANT_META.map((v) => (
          <button
            key={v.id}
            type="button"
            className="sn-variant-pill-btn"
            aria-current={props.variant === v.id ? "page" : undefined}
            onClick={() => props.onSelectVariant(v.id)}
          >
            <span className="font-mono">{v.key}</span>
            <span className="sn-pill-dot">·</span>
            <span>{v.name}</span>
          </button>
        ))}
      </nav>
    </div>,
    document.body,
  );
}
