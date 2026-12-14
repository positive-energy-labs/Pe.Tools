import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { peClient } from "#/host/pe-client";

interface EngineHealth {
  readonly ok: boolean;
  readonly pid?: number;
  readonly worlds?: number;
  readonly residentBytes?: number;
  readonly maxBytes?: number;
  readonly replayArtifactPresent?: boolean;
}

let activeGalleryRoot = false;

const ROUND_2_CARDS = [
  {
    eyebrow: "Synthesis 1 · Corridors, Walk, Picture & Dev Proof",
    title: "Corridors · Live Pe.Space.Engine Workbench",
    href: "/proto-r2-space",
    modes: [
      { label: "Steer", href: "/proto-r2-space?mode=steer" },
      { label: "Walk", href: "/proto-r2-space?mode=walk" },
      { label: "Picture", href: "/proto-r2-space?mode=picture" },
      { label: "Prove", href: "/proto-r2-space?mode=prove" },
    ],
    summary:
      "Fuses Astra A drafting craft + Neon A linked 3D/Plan/Elevation + Astra D moving-section Walk + Astra C/Neon C Human vs. Pea Picture Studio + Dev Proof replay. Wired live to /pe/space-engine/* on the real 244,007-triangle Chadds East Garage PSC1.",
    liveNote:
      "Live HTTP: /pe/space-engine/{health,worlds/ensure,route/solve,route/steer,query/sweep,worlds/delta}",
  },
  {
    eyebrow: "Synthesis 2 · Manual S, Equipment Selection, Airflow & Ventilation",
    title: "Sizing · Select ⇄ Balance",
    href: "/proto-r2-mans",
    modes: [
      { label: "Select", href: "/proto-r2-mans?view=select" },
      { label: "Balance", href: "/proto-r2-mans?view=balance" },
      { label: "Reconcile", href: "/proto-r2-mans?view=reconcile" },
      { label: "Check & Issue", href: "/proto-r2-mans?view=issue" },
    ],
    summary:
      "Fuses Neon A searchable plant tree & 2D Thermal Sizing Envelope + Astra A tick-marked Manual S rulers + Astra D conserved Sankey Air Paths + Astra B editable Terminal Balance + Neon B Untying-the-Knot diff + Neon C IRC/62.2/62.1 & Weird Loads + Astra C Boiler Plant matrix & BoD.",
    liveNote: "Grounded in real Positive Energy Chadds Ford, Osuri & Cleremont poc-flow fixtures",
  },
] as const;

const WAVE_1_GROUPS = [
  {
    title: "Space / 3D Substrate (8 blind variants)",
    leftProvider: "Astra 6.3 (GPT-6.3 Astra)",
    leftRoute: "/proto-space-astra",
    leftItems: [
      { id: "a", name: "Steer ★", desc: "Warm-paper axonometric drafting + sparkline route cards" },
      { id: "b", name: "Prove", desc: "5-stage ADR 0074 waterfall + regression rehearsal" },
      { id: "c", name: "Curate ★", desc: "Side-by-side What Human sees vs. What Pea sees" },
      { id: "d", name: "Walk ★", desc: "105-station clearance histogram + moving 3D section" },
    ],
    rightProvider: "Neon (Gemini 4 Neon)",
    rightRoute: "/proto-space-neon",
    rightItems: [
      {
        id: "a",
        name: "Corridor Sandbox ★",
        desc: "Real Three.js WebGL + XY Plan + XZ Section steering",
      },
      {
        id: "b",
        name: "Perf & Proof Lab ★",
        desc: "Dark WebGL BVH/Voxel debugger + triangle witnesses",
      },
      {
        id: "c",
        name: "Picture Studio",
        desc: "Ghost before/after + 6-face section box + v2 recipes",
      },
      {
        id: "d",
        name: "Spatial Observatory",
        desc: "Live Visibility/Graphics templates + Rev 145–149 tape",
      },
    ],
  },
  {
    title: "Manual S, Equipment Selection, Airflow & Ventilation (8 blind variants)",
    leftProvider: "Astra 6.3 (GPT-6.3 Astra)",
    leftRoute: "/proto-mans-astra",
    leftItems: [
      { id: "a", name: "Sizing ★", desc: "Braun/Tufte tick-marked ratio rulers + plant rollup" },
      { id: "b", name: "Reconcile ★", desc: "4-source strip + editable Terminal Balance table" },
      { id: "c", name: "Design flow ★", desc: "Boiler Plant matrix (WHB285/399) + live BoD sheet" },
      { id: "d", name: "Air paths ★", desc: "Conserved Sankey supply→room→return CFM ribbons" },
    ],
    rightProvider: "Neon (Gemini 4 Neon)",
    rightRoute: "/proto-mans-neon",
    rightItems: [
      {
        id: "a",
        name: "Sizing Desk ★",
        desc: "45-unit tree-grid with inline swaps & override trail",
      },
      { id: "b", name: "Knot & Balance", desc: "Untying-the-Knot diff ledger + Rev B RHVAC sim" },
      {
        id: "c",
        name: "Project Flow ★",
        desc: "Live IRC M1505.4.3 matrix + 62.2/62.1 + Weird Loads",
      },
      {
        id: "d",
        name: "Thermal Atlas ★",
        desc: "2D Sens vs. Heat sizing scatter + Party vectors + re-zone",
      },
    ],
  },
] as const;

function GalleryContent() {
  const [health, setHealth] = useState<EngineHealth | null>(null);

  useEffect(() => {
    let active = true;
    peClient
      .response("space-engine.health", {}, { signal: AbortSignal.timeout(5000) })
      .then((res) => (res.ok ? (res.json() as Promise<EngineHealth>) : null))
      .then((data) => {
        if (active && data?.ok) setHealth(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const residentMb =
    health?.residentBytes !== undefined ? (health.residentBytes / (1024 * 1024)).toFixed(1) : null;

  return (
    <div
      style={{
        position: "fixed",
        inset: "32px 0 0 0",
        zIndex: 20,
        overflow: "auto",
        background: "var(--pe-ground, #f4f1ea)",
        color: "var(--pe-ink, #1c1b18)",
        fontFamily: "var(--pe-font-sans, system-ui, sans-serif)",
        padding: "28px 36px 56px",
      }}
    >
      <div style={{ maxWidth: 1320, margin: "0 auto" }}>
        <header
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 16,
            paddingBottom: 18,
            borderBottom: "1px solid var(--pe-rule, #d8d3c8)",
            marginBottom: 24,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: "-0.015em" }}>
              Cleanroom Protoui Gallery 2 — Space / Corridors &amp; Manual S / Sizing
            </h1>
            <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--pe-ink-muted, #605c54)" }}>
              18 reviewable surfaces on{" "}
              <code style={{ fontFamily: "var(--pe-font-mono, monospace)", fontSize: 12 }}>
                proto/cleanroom-space-mans-20261214
              </code>{" "}
              (off{" "}
              <code style={{ fontFamily: "var(--pe-font-mono, monospace)", fontSize: 12 }}>
                crusade/spatial-3d-cache-20261213
              </code>
              ): 2 Round 2 Synthesis Flagships + 16 Wave 1 blind Astra 6.3 vs. Neon variants.
            </p>
          </div>
          <div
            style={{
              padding: "6px 12px",
              borderRadius: 6,
              border: `1px solid ${health?.ok ? "#7fb593" : "#cfc9bc"}`,
              background: health?.ok ? "#e7f4ec" : "#ede9df",
              color: health?.ok ? "#1e5b36" : "#5e5a52",
              fontFamily: "var(--pe-font-mono, monospace)",
              fontSize: 12,
              whiteSpace: "nowrap",
            }}
          >
            {health?.ok
              ? `LIVE PE.SPACE.ENGINE · PID ${health.pid ?? "?"} · ${residentMb ?? "0"} MiB${health.replayArtifactPresent ? " · Chadds 244k-tri ready" : ""}`
              : "STANDALONE WEB · Fixture mode (start Pe.Host for live Pe.Space.Engine)"}
          </div>
        </header>

        <section style={{ marginBottom: 32 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              marginBottom: 12,
            }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: 12,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "var(--pe-ink-muted, #605c54)",
              }}
            >
              Round 2 — First-Principles Synthesis Flagships (Start Here)
            </h2>
            <span
              style={{
                fontSize: 12,
                color: "var(--pe-ink-muted, #605c54)",
                fontFamily: "var(--pe-font-mono, monospace)",
              }}
            >
              Corridors · Sizing
            </span>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(460px, 1fr))",
              gap: 16,
            }}
          >
            {ROUND_2_CARDS.map((card) => (
              <div
                key={card.href}
                style={{
                  background: "var(--pe-paper, #fbf9f4)",
                  border: "1px solid var(--pe-rule, #d5cfc2)",
                  borderRadius: 8,
                  padding: "16px 18px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "baseline",
                    gap: 12,
                  }}
                >
                  <span
                    style={{
                      fontSize: 11.5,
                      color: "var(--pe-ink-muted, #686359)",
                      fontFamily: "var(--pe-font-mono, monospace)",
                    }}
                  >
                    {card.eyebrow}
                  </span>
                  <a
                    href={card.href}
                    style={{
                      fontSize: 12.5,
                      fontFamily: "var(--pe-font-mono, monospace)",
                      fontWeight: 600,
                      color: "var(--pe-ink, #1c1b18)",
                      textDecoration: "underline",
                    }}
                  >
                    {card.href} →
                  </a>
                </div>

                <a
                  href={card.href}
                  style={{
                    fontSize: 17,
                    fontWeight: 650,
                    color: "var(--pe-ink, #1c1b18)",
                    textDecoration: "none",
                  }}
                >
                  {card.title}
                </a>

                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.48, color: "#4a463f" }}>
                  {card.summary}
                </p>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                  {card.modes.map((m) => (
                    <a
                      key={m.href}
                      href={m.href}
                      style={{
                        padding: "4px 10px",
                        borderRadius: 5,
                        border: "1px solid #cfc9bc",
                        background: "#f3efe6",
                        color: "#22201c",
                        fontSize: 12,
                        fontWeight: 550,
                        textDecoration: "none",
                      }}
                    >
                      {m.label} →
                    </a>
                  ))}
                </div>

                <div
                  style={{
                    marginTop: 4,
                    paddingTop: 8,
                    borderTop: "1px dashed #dcd6c9",
                    fontSize: 11.5,
                    fontFamily: "var(--pe-font-mono, monospace)",
                    color: "#6b665c",
                  }}
                >
                  {card.liveNote}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "baseline",
              marginBottom: 12,
            }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: 12,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "var(--pe-ink-muted, #605c54)",
              }}
            >
              Wave 1 — 16 Blind Dual-Provider Variants (Astra 6.3 vs. Neon)
            </h2>
            <span style={{ fontSize: 12, color: "var(--pe-ink-muted, #605c54)" }}>
              ★ = Mega Review standout
            </span>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {WAVE_1_GROUPS.map((group) => (
              <div
                key={group.title}
                style={{
                  background: "var(--pe-paper, #fbf9f4)",
                  border: "1px solid var(--pe-rule, #d5cfc2)",
                  borderRadius: 8,
                  padding: "16px 18px",
                }}
              >
                <h3 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 650 }}>{group.title}</h3>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))",
                    gap: 20,
                  }}
                >
                  {[
                    {
                      provider: group.leftProvider,
                      route: group.leftRoute,
                      items: group.leftItems,
                    },
                    {
                      provider: group.rightProvider,
                      route: group.rightRoute,
                      items: group.rightItems,
                    },
                  ].map((col) => (
                    <div key={col.route}>
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          fontSize: 12.5,
                          fontWeight: 600,
                          paddingBottom: 6,
                          borderBottom: "1px solid #e1dcd0",
                          marginBottom: 6,
                        }}
                      >
                        <span>{col.provider}</span>
                        <a
                          href={col.route}
                          style={{
                            fontFamily: "var(--pe-font-mono, monospace)",
                            fontWeight: 500,
                            color: "#4a463f",
                          }}
                        >
                          {col.route}
                        </a>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {col.items.map((item) => (
                          <a
                            key={item.id}
                            href={`${col.route}?variant=${item.id}`}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "baseline",
                              gap: 12,
                              padding: "5px 6px",
                              borderRadius: 4,
                              textDecoration: "none",
                              color: "inherit",
                              fontSize: 13,
                            }}
                          >
                            <span
                              style={{
                                fontFamily: "var(--pe-font-mono, monospace)",
                                fontWeight: 600,
                                whiteSpace: "nowrap",
                              }}
                            >
                              {item.id.toUpperCase()} · {item.name}
                            </span>
                            <span
                              style={{
                                fontSize: 12.5,
                                color: "#605c54",
                                textAlign: "right",
                              }}
                            >
                              {item.desc}
                            </span>
                          </a>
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
}

export function ProtoGallery2Mount() {
  const [ownsPortal, setOwnsPortal] = useState(false);

  useEffect(() => {
    if (activeGalleryRoot) return;
    activeGalleryRoot = true;
    setOwnsPortal(true);
    return () => {
      activeGalleryRoot = false;
      setOwnsPortal(false);
    };
  }, []);

  if (!ownsPortal) return null;
  return createPortal(<GalleryContent />, document.body);
}
