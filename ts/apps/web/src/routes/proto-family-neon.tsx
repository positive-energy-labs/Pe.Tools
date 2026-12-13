/**
 * Cleanroom `protoui` exploration route for Family & Families (Family Foundry).
 * URL: `/proto-family-neon?variant=a|b|c|d`
 *
 * Mounts 4 structurally distinct interactive concepts over the same real firm fixtures
 * (MagicAire HCB + real LlamaParse p.6/p.7 renders & bboxes, CAP Horizontal AHU w/ ESTIMATED
 * ratios, and real HP.json / Fan.json / BASE.json batch migrator patches).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Surface } from "@pe/ui/pane";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import "#/proto/family-neon/proto-family.css";
import { useFoundryState } from "#/proto/family-neon/state";
import { VariantAChartSheet } from "#/proto/family-neon/variants/variant-a-chart-sheet";
import { VariantBSiblingDocks } from "#/proto/family-neon/variants/variant-b-sibling-docks";
import { VariantCCutSheetDesk } from "#/proto/family-neon/variants/variant-c-cutsheet-desk";
import { VariantDAnatomyAtlas } from "#/proto/family-neon/variants/variant-d-anatomy-atlas";

type VariantKey = "a" | "b" | "c" | "d";

const VARIANTS: readonly {
  readonly key: VariantKey;
  readonly code: string;
  readonly name: string;
}[] = [
  { key: "a", code: "A", name: "Chart & Sheet" },
  { key: "b", code: "B", name: "Sibling Docks" },
  { key: "c", code: "C", name: "Cut-Sheet Desk" },
  { key: "d", code: "D", name: "Anatomy Atlas" },
];

function parseVariant(raw: unknown): VariantKey {
  if (raw === "a" || raw === "b" || raw === "c" || raw === "d") return raw;
  return "a";
}

function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  // CodeMirror 6 content area
  if (el.closest(".cm-editor")) return true;
  // Grid cells capture ArrowLeft/ArrowRight when focused
  if (el.closest('[role="grid"], [role="gridcell"]')) return true;
  return false;
}

export const Route = createFileRoute("/proto-family-neon")({
  validateSearch: (search: Record<string, unknown>): { variant?: VariantKey } =>
    search.variant === "a" ||
    search.variant === "b" ||
    search.variant === "c" ||
    search.variant === "d"
      ? { variant: search.variant }
      : {},
  component: ProtoFamilyNeonRoute,
});

function ProtoFamilyNeonRoute() {
  const visible = useContext(RouteVisibility);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [isVisibleMount, setIsVisibleMount] = useState(false);
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const variant: VariantKey = parseVariant(search.variant);
  const state = useFoundryState();

  // R4Frame mounts unregistered routes in both a hidden Desk slot and the visible pane;
  // only the visible mount paints the full-viewport cleanroom stage.
  useLayoutEffect(() => {
    const el = sentinelRef.current;
    if (!el || !visible) {
      setIsVisibleMount(false);
      return;
    }
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setIsVisibleMount(rect.width > 0 && rect.height > 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  const setVariant = useCallback(
    (next: VariantKey) => {
      void navigate({
        search: (prev) => ({ ...prev, variant: next }),
        replace: true,
      });
    },
    [navigate],
  );

  const stepVariant = useCallback(
    (delta: -1 | 1) => {
      const idx = VARIANTS.findIndex((v) => v.key === variant);
      const next = VARIANTS[(idx + delta + VARIANTS.length) % VARIANTS.length]!;
      setVariant(next.key);
    },
    [setVariant, variant],
  );

  // Arrow-key cycling disabled while typing in inputs, CodeMirror, or navigating inside Grid
  useEffect(() => {
    if (!import.meta.env.DEV || !isVisibleMount) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      stepVariant(e.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepVariant, isVisibleMount]);

  const currentMeta = VARIANTS.find((v) => v.key === variant) ?? VARIANTS[0]!;

  return (
    <div ref={sentinelRef} className="size-full min-h-0 min-w-0 flex-1">
      {isVisibleMount && (
        <div className="proto-family-stage">
          <Surface>
            <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col pb-12">
              {variant === "a" && <VariantAChartSheet state={state} />}
              {variant === "b" && <VariantBSiblingDocks state={state} />}
              {variant === "c" && <VariantCCutSheetDesk state={state} />}
              {variant === "d" && <VariantDAnatomyAtlas state={state} />}
            </div>

            {/* Fixed bottom-center protoui switcher pill (gated out of prod builds) */}
            {import.meta.env.DEV && (
              <nav className="proto-switcher" aria-label="Prototype variant switcher">
                <button type="button" aria-label="Previous variant" onClick={() => stepVariant(-1)}>
                  ←
                </button>
                <span className="px-1">
                  {currentMeta.code} — {currentMeta.name}
                </span>
                <span className="inline-flex items-center gap-0.5 border-l border-[#3c465e] pl-1.5">
                  {VARIANTS.map((v) => (
                    <button
                      key={v.key}
                      type="button"
                      aria-current={v.key === variant ? "true" : undefined}
                      onClick={() => setVariant(v.key)}
                    >
                      {v.code}
                    </button>
                  ))}
                </span>
                <button type="button" aria-label="Next variant" onClick={() => stepVariant(1)}>
                  →
                </button>
              </nav>
            )}
          </Surface>
        </div>
      )}
    </div>
  );
}
