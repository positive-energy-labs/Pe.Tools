/**
 * Top Studio Situation Rail for `/proto-r2-family`:
 * - Sibling Round 2 links (`/proto-gallery`, `/proto-r2-sheet`, `/proto-r2-family`, `/proto-r2-standards`)
 * - 3 integrated Studio modes (`Bench` | `Matrix` | `Proof Sheet`)
 * - `Live Revit` | `Fixture` source switcher + live loaded-families picker (category + search)
 *   + `Capture live family` action wired to `revit.catalog.loaded-families` & `families.capture`/`family.capture`
 * - Honest Reach indicator (`.rfa file` vs `loaded in project · N placed · ≠ disk`)
 */
import { useMemo, useState } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Button, Chip, Switcher } from "@pe/ui/write";
import type { LiveLoadedFamily } from "./live-revit";
import type { FixtureSpecId } from "./model";
import { useStudio, type SourceMode, type StudioMode } from "./store";

export function StudioHeader() {
  const s = useStudio();
  const { live } = s;
  const [categoryFilter, setCategoryFilter] = useState<string>("All");

  const filteredCatalog = useMemo(() => {
    if (categoryFilter === "All") return live.catalog;
    return live.catalog.filter((f) => f.categoryName === categoryFilter);
  }, [categoryFilter, live.catalog]);

  const familyMenu = useCollection<LiveLoadedFamily>({
    nodes: useMemo(
      () => filteredCatalog.map((f) => ({ key: String(f.familyId), item: f })),
      [filteredCatalog],
    ),
    text: (f) => `${f.familyName} ${f.categoryName} ${f.typeNames.join(" ")}`,
    mode: "fuzzy",
    onPick: (key) => {
      const id = Number(key);
      live.setSelectedFamilyId(id);
      void live.captureSelected(id);
    },
  });

  const categoryMenu = useCollection<string>({
    nodes: useMemo(
      () => [
        { key: "All", item: `All categories (${live.catalog.length})` },
        ...live.categories.map((c) => ({
          key: c,
          item: `${c} (${live.catalog.filter((f) => f.categoryName === c).length})`,
        })),
      ],
      [live.catalog, live.categories],
    ),
    text: (x) => x,
    mode: "fuzzy",
    onPick: (key) => setCategoryFilter(key),
  });

  const reachSummary = useMemo(() => {
    if (s.isUsingLiveSpec && live.captured) {
      if (live.captured.kind === "rfa") {
        return {
          text: `.rfa open · ${live.captured.docTitle}`,
          tone: "done" as const,
          dashed: false,
        };
      }
      return {
        text: `loaded in ${live.captured.docTitle} · ${live.captured.placedInstanceCount} placed · ≠ disk`,
        tone: "caution" as const,
        dashed: true,
      };
    }
    if (s.sourceMode === "live" && live.connected && live.activeDoc) {
      return {
        text: live.activeDoc.isFamilyDocument
          ? `.rfa open · ${live.activeDoc.title}`
          : `connected · ${live.activeDoc.title}`,
        tone: undefined,
        dashed: false,
      };
    }
    return {
      text:
        s.fixtureId === "hcb"
          ? ".rfa fixture · loaded in project · 4 placed · ≠ disk"
          : ".rfa file · 13 types · 0 placed",
      tone: s.fixtureId === "hcb" ? ("caution" as const) : undefined,
      dashed: true,
    };
  }, [live.activeDoc, live.captured, live.connected, s.fixtureId, s.isUsingLiveSpec, s.sourceMode]);

  const stagedTotal = s.staged.size + s.sliceEditCount;

  return (
    <header className="r2f-situation">
      {/* Left: Plane links + Studio mode switcher */}
      <div className="flex flex-wrap items-center gap-2">
        <nav aria-label="Round 2 Synthesis planes" className="flex items-center gap-0.5">
          <a href="/proto-gallery" className="r2f-nav-link">
            Gallery
          </a>
          <span className="text-ink-mute">/</span>
          <a href="/proto-r2-sheet" className="r2f-nav-link">
            Values
          </a>
          <a href="/proto-r2-family" aria-current="page" className="r2f-nav-link">
            Structure
          </a>
          <a href="/proto-r2-standards" className="r2f-nav-link">
            Standards
          </a>
        </nav>

        <Switcher
          label="Studio mode"
          value={s.mode}
          onChange={(v) => s.setMode(v as StudioMode)}
          options={[
            { value: "bench", label: "Bench" },
            { value: "matrix", label: "Matrix" },
            { value: "proof", label: "Proof Sheet" },
          ]}
        />
      </div>

      {/* Center: Live Revit | Fixture source switcher + Family picker */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5">
          <span
            className="r2f-live-dot"
            data-off={!live.connected || undefined}
            title={
              live.connected
                ? `Connected to Revit (${live.activeDoc?.title ?? "active session"})`
                : "No connected Revit session detected via useMachine()"
            }
          />
          <Switcher
            label="Data source"
            value={s.sourceMode}
            onChange={(v) => s.setSourceMode(v as SourceMode)}
            options={[
              {
                value: "live",
                label: live.connected ? "Live Revit" : "Live Revit (offline)",
                hint: live.connected
                  ? `Connected: ${live.activeDoc?.title ?? "Revit"}`
                  : "No live Revit session connected",
              },
              { value: "fixture", label: "Fixture" },
            ]}
          />
        </span>

        {s.sourceMode === "fixture" ? (
          <Switcher
            label="Fixture family"
            value={s.fixtureId}
            onChange={(v) => s.setFixtureId(v as FixtureSpecId)}
            options={[
              { value: "hcb", label: "MagicAire HCB (78×8)" },
              { value: "cap", label: "CAP Horizontal AHU (86×13)" },
            ]}
          />
        ) : live.connected && live.activeDoc ? (
          <div className="flex flex-wrap items-center gap-1">
            {live.docs.length > 1 && (
              <select
                aria-label="Open Revit document"
                data-control
                value={live.activeDoc.openId}
                onChange={(e) => live.selectDoc(e.target.value)}
                className="font-mono text-small"
              >
                {live.docs.map((d) => (
                  <option key={d.openId} value={d.openId}>
                    {d.isFamilyDocument ? ".rfa " : ".rvt "}
                    {d.title}
                  </option>
                ))}
              </select>
            )}

            {!live.activeDoc.isFamilyDocument && (
              <>
                <Menu
                  of={categoryMenu}
                  label="Filter loaded families by category"
                  search
                  row={(x) => ({ title: x })}
                  trigger={(t) => (
                    <Button kind="quiet" label="Category filter" {...t}>
                      {categoryFilter === "All"
                        ? `Cat: All (${live.catalog.length})`
                        : categoryFilter}{" "}
                      ▾
                    </Button>
                  )}
                />
                <Menu
                  of={familyMenu}
                  label="Pick loaded Revit family"
                  search
                  row={(f) => ({
                    title: f.familyName,
                    meta: `${f.categoryName} · ${f.typeCount}t · ${f.placedInstanceCount}p`,
                  })}
                  trigger={(t) => (
                    <Button
                      kind="framed"
                      label="Loaded Revit family"
                      busy={live.catalogLoading}
                      {...t}
                    >
                      <span className="max-w-52 truncate font-mono">
                        {live.selectedEntry?.familyName ??
                          live.captured?.familyName ??
                          (live.catalogLoading ? "Loading families…" : "Pick live family")}
                      </span>{" "}
                      ▾
                    </Button>
                  )}
                />
              </>
            )}

            <Button
              kind="commit"
              label={
                live.activeDoc.isFamilyDocument ? "Capture active .rfa" : "Capture live family"
              }
              busy={live.captureLoading}
              refusal={
                !live.activeDoc.isFamilyDocument && live.selectedFamilyId === null
                  ? "Pick a loaded family first"
                  : null
              }
              onPress={() => void live.captureSelected()}
            />
          </div>
        ) : (
          <span className="font-mono text-small text-ink-2">
            No live Revit connected · showing {s.fixtureId === "hcb" ? "MagicAire HCB" : "CAP AHU"}{" "}
            stand-in
          </span>
        )}
      </div>

      {/* Right: Reach indicator, live errors, staged edits */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(live.catalogError || live.captureError) && s.sourceMode === "live" && (
          <Chip tone="alarm" hint={live.captureError ?? live.catalogError ?? undefined}>
            {(live.captureError ?? live.catalogError ?? "").slice(0, 42)}
          </Chip>
        )}
        <Chip tone={reachSummary.tone} dashed={reachSummary.dashed}>
          {reachSummary.text}
        </Chip>
        {stagedTotal > 0 && (
          <>
            <Chip tone="pea">{stagedTotal} staged</Chip>
            <Button kind="quiet" label="Discard" onPress={s.discardAll} />
          </>
        )}
      </div>
    </header>
  );
}
