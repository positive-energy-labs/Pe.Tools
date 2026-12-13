import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "@tanstack/react-router";
import { useMachine } from "#/machine/use-machine";
import { machineOf } from "#/machine/model";

const R2_PLANES = [
  {
    to: "/proto-r2-sheet" as const,
    plane: "Plane 1 · Values",
    title: "Loom on Targets",
    pitch:
      "Target-keyed Excel workbook (Sheet | Loom | Loaded Families) + zoomed PDF crop review drawer + void-cell handoff into Standards.",
    liveOps:
      "revit.catalog.schedules · revit.detail.schedules · schedule.capture · loaded-families",
  },
  {
    to: "/proto-r2-family" as const,
    plane: "Plane 2 · Structure",
    title: "Causal CAD Bench + Proof Sheet",
    pitch:
      "Drafting-grade CAD plan/face drawing with causal part slicing, zero-Revit Gut Check, 5-station Foundry rail, all-types Matrix, and real HCB PDF Proof Sheet with Letter Reuse Guard.",
    liveOps: "revit.catalog.loaded-families · families.capture · family.capture",
  },
  {
    to: "/proto-r2-standards" as const,
    plane: "Plane 3 · Standards",
    title: "Unified Specs & Fleet Migrator Timetable",
    pitch:
      "Unifies 27 firm schedule specs, 42-family migrator patches, and shared $include capability fragments into one per-step refusal & convergence timetable.",
    liveOps: "revit.catalog.schedules · revit.catalog.loaded-families · families.plan",
  },
  {
    to: "/proto-r2-open" as const,
    plane: "Plane 4 · Machine",
    title: "Timetable + Year-Latitude Chart + Holdings Cockpit",
    pitch:
      "Document-first 5-state Launch Sentence Ticket + Admiralty Year-Latitude Chart with Signal Chain wire adapters + slide-over Blocking Modal Peek, Holdings & Target-Receipt Handover.",
    liveOps: "useMachine (live Revit sessions, open docs, recents) · OpenControls",
  },
] as const;

const W1_GROUPS = [
  {
    domain: "Schedules (8 blind variants)",
    fable: {
      route: "/proto-schedules-fable" as const,
      variants: [
        { k: "a", name: "Timetable", note: "Full-width sheet + bottom Work & PDF crop dock" },
        {
          k: "b",
          name: "Standards desk",
          note: "Spec library front door + $include outline + diff",
        },
        { k: "c", name: "Review ledger", note: "Change inbox spine (A/X) + zoomed PDF evidence" },
        { k: "d", name: "Loom ★", note: "All 21 Mech schedules woven by $include + minimap" },
      ],
    },
    neon: {
      route: "/proto-schedules-neon" as const,
      variants: [
        {
          k: "a",
          name: "Timetable Workbench",
          note: "Collapsible roster + Live/Spec/Batch + Cell Ledger",
        },
        {
          k: "b",
          name: "Zero-Chrome Sheet ★",
          note: "100% canvas Excel tabs + Combobox + slide-over drawers",
        },
        { k: "c", name: "Dual-Plane Companion", note: "Type Map lens + side-by-side Context Deck" },
        {
          k: "d",
          name: "Atlas & Pipeline",
          note: "29×5 Fragment Dot Atlas + Cross-Schedule Ripple",
        },
      ],
    },
  },
  {
    domain: "Family & Families (8 blind variants)",
    fable: {
      route: "/proto-family-fable" as const,
      variants: [
        { k: "a", name: "Ledger", note: "Scope-zoomable 56-family fleet ↔ 1-family grid + ≠ disk" },
        { k: "b", name: "Bench ★", note: "CAD Plan/Face + Gut Check + 5-station Foundry rail" },
        {
          k: "c",
          name: "Proof sheet ★",
          note: "Real HCB PDF workspace + family lettered like sheet",
        },
        {
          k: "d",
          name: "Timetable ★",
          note: "42×6 per-step refusal migrator timetable + CM6 JSON",
        },
      ],
    },
    neon: {
      route: "/proto-family-neon" as const,
      variants: [
        {
          k: "a",
          name: "Chart & Sheet ★",
          note: "78×8 Excel grid with fx/⚡/inst badges + inspector",
        },
        {
          k: "b",
          name: "Sibling Docks",
          note: "Explicit /family vs /families split + transposable matrix",
        },
        {
          k: "c",
          name: "Cut-Sheet Desk ★",
          note: "Letter Reuse Guard (p.6 ≠ p.7) + SVG bboxes + Audit",
        },
        {
          k: "d",
          name: "Anatomy Atlas ★",
          note: "Tri-view blueprint with causal part-to-param slicing",
        },
      ],
    },
  },
  {
    domain: "Open / Sessions / Documents (8 blind variants)",
    fable: {
      route: "/proto-open-fable" as const,
      variants: [
        {
          k: "a",
          name: "Timetable ★",
          note: "Document-first board + 5-state Launch Sentence Ticket",
        },
        {
          k: "b",
          name: "Engine room",
          note: "Horizontal session bays + inline blocking dialog cards",
        },
        { k: "c", name: "Chart ★", note: "Admiralty Year-Latitude Chart (crossing = upgrade)" },
        { k: "d", name: "Manifest", note: "Command bar staging batch opens in a flag grid + JSON" },
      ],
    },
    neon: {
      route: "/proto-open-neon" as const,
      variants: [
        {
          k: "a",
          name: "Timetable & Ticket",
          note: "Top Engine Strip + Launch Sentence + snap-in flags",
        },
        { k: "b", name: "Engine Bays ★", note: "Workshared Holdings Manifest + borrowed subjects" },
        {
          k: "c",
          name: "The Patch Bay ★",
          note: "SVG patch cords + Signal Chain wire flag adapters",
        },
        {
          k: "d",
          name: "Command & Blotter",
          note: "Combobox + Signal Blotter + modal observation TTL",
        },
      ],
    },
  },
] as const;

export function ProtoGallery() {
  const probe = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState(false);
  const { reading } = useMachine();
  const machine = machineOf(reading);
  const sessions = machine?.revit.sessions ?? [];
  const liveSessions = sessions.length;
  const liveDocs = sessions.reduce((sum, s) => sum + (s.documents?.length ?? 0), 0);

  useLayoutEffect(() => {
    const el = probe.current;
    if (!el) return;
    setMount(!el.closest("[inert]"));
  }, []);

  const content = (
    <div
      data-ground="desk"
      className="fixed inset-x-0 bottom-0 top-[32px] z-30 overflow-auto p-6"
      style={{ background: "var(--pe-ground)", color: "var(--pe-ink)" }}
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-8 pb-12">
        <header className="flex flex-wrap items-baseline justify-between gap-4 border-b border-[var(--pe-line)] pb-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-lg font-semibold tracking-tight">
              Cleanroom Protoui Gallery — Schedules · Family Foundry · Open/Sessions
            </h1>
            <p className="text-xs text-[var(--pe-muted)]">
              28 total reviewable surfaces: 4 Round 2 First-Principles Synthesis Planes (live-Revit
              wired) + 24 Wave 1 blind Fable vs. Neon variants.
            </p>
          </div>
          <div
            className="rounded px-2.5 py-1 font-mono text-xs"
            style={{
              border: "1px solid var(--pe-line)",
              background: liveDocs > 0 ? "var(--pe-pea-bg, transparent)" : "var(--pe-page)",
            }}
          >
            {liveDocs > 0
              ? `LIVE REVIT · ${liveSessions} session${liveSessions === 1 ? "" : "s"} · ${liveDocs} open doc${liveDocs === 1 ? "" : "s"}`
              : "OFFLINE / FIXTURE MODE · connect Revit + Host for Live Chadds data"}
          </div>
        </header>

        <section className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--pe-muted)]">
              Round 2 — Four-Plane Synthesis & Pivots (Start Here)
            </h2>
            <span className="font-mono text-xs text-[var(--pe-muted)]">
              Values · Structure · Standards · Machine
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {R2_PLANES.map((p) => (
              <Link
                key={p.to}
                to={p.to}
                className="flex flex-col gap-1.5 rounded border border-[var(--pe-line)] p-4 transition-colors hover:border-[var(--pe-ink)]"
                style={{ background: "var(--pe-page)" }}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-mono text-xs text-[var(--pe-muted)]">{p.plane}</span>
                  <span className="font-mono text-xs underline">{p.to} →</span>
                </div>
                <div className="text-sm font-semibold">{p.title}</div>
                <p className="text-xs leading-relaxed text-[var(--pe-muted)]">{p.pitch}</p>
                <div className="pt-1 font-mono text-[11px] text-[var(--pe-muted)]">
                  Live ops: {p.liveOps}
                </div>
              </Link>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--pe-muted)]">
              Wave 1 — 24 Blind Dual-Provider Variants (Fable vs. Neon)
            </h2>
            <span className="font-mono text-xs text-[var(--pe-muted)]">
              ★ = Mega Review standout
            </span>
          </div>
          <div className="flex flex-col gap-4">
            {W1_GROUPS.map((g) => (
              <div
                key={g.domain}
                className="flex flex-col gap-3 rounded border border-[var(--pe-line)] p-4"
                style={{ background: "var(--pe-page)" }}
              >
                <div className="text-sm font-semibold">{g.domain}</div>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {(
                    [
                      ["Fable (Claude Fable 5.2)", g.fable],
                      ["Neon (Gemini 4 Neon)", g.neon],
                    ] as const
                  ).map(([label, side]) => (
                    <div key={label} className="flex flex-col gap-1.5">
                      <div className="flex items-baseline justify-between border-b border-[var(--pe-line)] pb-1">
                        <span className="text-xs font-medium">{label}</span>
                        <span className="font-mono text-[11px] text-[var(--pe-muted)]">
                          {side.route}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1">
                        {side.variants.map((v) => (
                          <Link
                            key={v.k}
                            to={side.route}
                            search={{ variant: v.k }}
                            className="flex items-baseline justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-[var(--pe-hover,rgba(0,0,0,0.04))]"
                          >
                            <span className="font-mono font-medium">
                              {v.k.toUpperCase()} · {v.name}
                            </span>
                            <span className="truncate text-[var(--pe-muted)]">{v.note}</span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );

  return (
    <div ref={probe} className="size-full">
      {mount ? createPortal(content, document.body) : null}
    </div>
  );
}
