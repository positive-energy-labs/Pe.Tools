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
      style={{
        position: "fixed",
        inset: "32px 0 0 0",
        zIndex: 40,
        overflow: "auto",
        background: "var(--ground-desk, #eceae2)",
        color: "var(--ink, #1f1e1b)",
        padding: "20px 28px 40px",
      }}
    >
      <div
        style={{
          maxWidth: 1280,
          margin: "0 auto",
          display: "flex",
          flexDirection: "column",
          gap: 24,
        }}
      >
        <header
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "baseline",
            justifyContent: "space-between",
            gap: 12,
            borderBottom: "1px solid var(--line, rgba(0,0,0,0.12))",
            paddingBottom: 14,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <h1 style={{ fontSize: 17, fontWeight: 600, margin: 0 }}>
              Cleanroom Protoui Gallery — Schedules · Family Foundry · Open/Sessions
            </h1>
            <p style={{ fontSize: 12, margin: 0, color: "var(--ink-2, #5f5b52)" }}>
              28 total reviewable surfaces: 4 Round 2 First-Principles Synthesis Planes (live-Revit
              wired) + 24 Wave 1 blind Fable vs. Neon variants.
            </p>
          </div>
          <div
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              padding: "4px 10px",
              borderRadius: 2,
              border: "1px solid var(--line, rgba(0,0,0,0.14))",
              background: liveDocs > 0 ? "var(--pea-tint, #e4efe6)" : "var(--ground-page, #f6f4ee)",
              color: liveDocs > 0 ? "var(--pea, #1e5f34)" : "var(--ink-2, #5f5b52)",
            }}
          >
            {liveDocs > 0
              ? `LIVE REVIT · ${liveSessions} session${liveSessions === 1 ? "" : "s"} · ${liveDocs} open doc${liveDocs === 1 ? "" : "s"}`
              : "OFFLINE / FIXTURE MODE · connect Revit + Host for Live Chadds data"}
          </div>
        </header>

        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <h2
              style={{
                fontSize: 11,
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
                margin: 0,
                color: "var(--ink-2, #5f5b52)",
              }}
            >
              Round 2 — Four-Plane Synthesis & Pivots (Start Here)
            </h2>
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "var(--ink-2, #5f5b52)",
              }}
            >
              Values · Structure · Standards · Machine
            </span>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(460px, 1fr))",
              gap: 10,
            }}
          >
            {R2_PLANES.map((p) => (
              <Link
                key={p.to}
                to={p.to}
                data-ground="page"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: "14px 16px",
                  borderRadius: 2,
                  border: "1px solid var(--line, rgba(0,0,0,0.14))",
                  background: "var(--ground-page, #f6f4ee)",
                  textDecoration: "none",
                  color: "inherit",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: 11,
                      color: "var(--ink-2, #5f5b52)",
                    }}
                  >
                    {p.plane}
                  </span>
                  <span
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: 11,
                      textDecoration: "underline",
                    }}
                  >
                    {p.to} →
                  </span>
                </div>
                <div style={{ fontSize: 14, fontWeight: 600 }}>{p.title}</div>
                <p
                  style={{
                    fontSize: 12,
                    lineHeight: 1.45,
                    margin: 0,
                    color: "var(--ink-2, #5f5b52)",
                  }}
                >
                  {p.pitch}
                </p>
                <div
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 10.5,
                    paddingTop: 2,
                    color: "var(--ink-3, #7a756b)",
                  }}
                >
                  Live ops: {p.liveOps}
                </div>
              </Link>
            ))}
          </div>
        </section>

        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <h2
              style={{
                fontSize: 11,
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
                margin: 0,
                color: "var(--ink-2, #5f5b52)",
              }}
            >
              Wave 1 — 24 Blind Dual-Provider Variants (Fable vs. Neon)
            </h2>
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "var(--ink-2, #5f5b52)",
              }}
            >
              ★ = Mega Review standout
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {W1_GROUPS.map((g) => (
              <div
                key={g.domain}
                data-ground="page"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  padding: "12px 16px",
                  borderRadius: 2,
                  border: "1px solid var(--line, rgba(0,0,0,0.14))",
                  background: "var(--ground-page, #f6f4ee)",
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 600 }}>{g.domain}</div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))",
                    gap: 16,
                  }}
                >
                  {(
                    [
                      ["Fable (Claude Fable 5.2)", g.fable],
                      ["Neon (Gemini 4 Neon)", g.neon],
                    ] as const
                  ).map(([label, side]) => (
                    <div key={label} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          borderBottom: "1px solid var(--line, rgba(0,0,0,0.1))",
                          paddingBottom: 4,
                          marginBottom: 2,
                        }}
                      >
                        <span style={{ fontSize: 11.5, fontWeight: 600 }}>{label}</span>
                        <span
                          style={{
                            fontFamily: "var(--font-mono)",
                            fontSize: 11,
                            color: "var(--ink-2, #5f5b52)",
                          }}
                        >
                          {side.route}
                        </span>
                      </div>
                      {side.variants.map((v) => (
                        <Link
                          key={v.k}
                          to={side.route}
                          search={{ variant: v.k }}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 10,
                            padding: "4px 6px",
                            borderRadius: 2,
                            fontSize: 12,
                            textDecoration: "none",
                            color: "inherit",
                          }}
                        >
                          <span
                            style={{
                              fontFamily: "var(--font-mono)",
                              fontWeight: 500,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {v.k.toUpperCase()} · {v.name}
                          </span>
                          <span
                            style={{
                              color: "var(--ink-2, #5f5b52)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {v.note}
                          </span>
                        </Link>
                      ))}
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
