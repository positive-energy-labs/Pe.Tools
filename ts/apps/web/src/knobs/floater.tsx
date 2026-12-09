/**
 * Dev-only tuning, dynamically imported by the shell. Edits live in this tab and replay links
 * load a verdict into another tab. It sits in a viewport corner on overlay's `Floater` (size kept
 * by its grip); dragging the title to another side moves it there, and the corner is kept too.
 * EXCEPTION to SURFACE-PHILOSOPHY P1: native range/colour controls have no ui primitive.
 * The deliberately separate dev skin remains bounded to this floater; production never loads it.
 */
import { browserAddress } from "#/route/url";
import {
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import { colorOf, type Token } from "@pe/ui/ground";
import { Floater } from "@pe/ui/overlay";
import { useKeys } from "@pe/ui/write";
import "#/ui.css";
import { webBuildStamp } from "@pe/web-kernel/host/build-stamp";
import {
  changedCount,
  copyText,
  knobModules,
  knobVersion,
  offeredOf,
  offeredLabel,
  overrideOf,
  resetKnob,
  setKnob,
  subscribe,
  type Knob,
  type KnobModule,
} from "@pe/web-kernel/knobs/knobs";
import { knobReplayUrl } from "./knob-url";

const TOOL: CSSProperties = {
  font: "12px/1.5 ui-monospace, Consolas, monospace",
  color: "#d4ff3a",
  background: "#111",
  border: "1px dashed #d4ff3a",
  colorScheme: "dark",
};
const BUTTON: CSSProperties = {
  font: "inherit",
  color: "inherit",
  background: "transparent",
  border: "1px solid currentColor",
  borderRadius: 3,
  padding: "2px 6px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0,
};
const INPUT: CSSProperties = {
  font: "inherit",
  color: "inherit",
  background: "#202020",
  border: "1px solid #d4ff3a44",
  borderRadius: 3,
  minWidth: 0,
  padding: "2px 4px",
};
const words = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2");
const isStandIn = (knob: Knob) => knob.kind === "choice" && knob.standIn;

function moduleEdits({ name, spec }: KnobModule) {
  return Object.entries(spec).flatMap(([group, knobs]) =>
    Object.entries(knobs).flatMap(([key, knob]) => {
      const value = overrideOf(`${name}.${group}.${key}`);
      if (value === undefined) return [];
      const unique =
        Object.values(spec).filter((entries) => Object.hasOwn(entries, key)).length === 1;
      return [{ key: unique ? key : `${group}.${key}`, knob, value }];
    }),
  );
}

function verdictText() {
  const sha = webBuildStamp.commit.slice(0, 8);
  const groups = knobModules().flatMap((module) => {
    const edits = moduleEdits(module).map(({ key, knob, value }) => {
      const text =
        typeof value === "string" && /^[\w#.+-]+$/.test(value) ? value : JSON.stringify(value);
      return `${key}=${text}${isStandIn(knob) ? " [stand-in]" : ""}`;
    });
    return edits.length ? [`${module.name}@${sha} ${edits.join(" ")}`] : [];
  });
  return [...groups, knobReplayUrl(browserAddress()).href].join(" · ");
}

/** Resolve a theme role only when the colour changes, not on every slider event. */
function hexOf(role: string): string {
  if (/^#[\da-f]{6}$/i.test(role)) return role;
  if (role === "theme") return "#808080";
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext(
    "2d",
  )!;
  ctx.fillStyle = colorOf(role as Token, document.body);
  ctx.fillRect(0, 0, 1, 1);
  return `#${[...ctx.getImageData(0, 0, 1, 1).data]
    .slice(0, 3)
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;
}

function ColourControl({ path, value }: { path: string; value: string }) {
  const hex = useMemo(() => hexOf(value), [value]);
  return (
    <>
      <input
        id={path}
        type="color"
        value={hex}
        onChange={(e) => setKnob(path, e.currentTarget.value)}
        style={{ width: 36, height: 24, padding: 0, border: 0, background: "none" }}
      />
      <span>{value}</span>
    </>
  );
}

function Control({ path, knob }: { path: string; knob: Knob }): ReactNode {
  const value = overrideOf(path) ?? knob.default;
  const [draft, setDraft] = useState<string | null>(null);
  const write = (next: unknown) => setKnob(path, next);
  switch (knob.kind) {
    case "number": {
      const shown = draft ?? String(value as number);
      const commit = () => {
        if (draft !== null && draft.trim()) write(Number(draft));
        setDraft(null);
      };
      return (
        <>
          <input
            id={path}
            type="range"
            min={knob.min}
            max={knob.max}
            step={knob.step}
            value={shown}
            onChange={(e) => {
              // Captures commit on release; visual sliders paint during the drag.
              if (knob.cost === "refetch") setDraft(e.currentTarget.value);
              else write(e.currentTarget.valueAsNumber);
            }}
            onPointerUp={commit}
            onKeyUp={commit}
            onBlur={commit}
            onPointerCancel={() => setDraft(null)}
            style={{ width: 100, minWidth: 40, accentColor: "#d4ff3a" }}
          />
          <input
            aria-label={`${knob.label} value`}
            type="number"
            min={knob.min}
            max={knob.max}
            step={knob.step}
            value={shown}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
              }
              if (e.key === "Escape") {
                e.stopPropagation();
                setDraft(null);
              }
            }}
            style={{ ...INPUT, width: 68 }}
          />
          <span style={{ width: 22, opacity: 0.65 }}>{knob.unit}</span>
        </>
      );
    }
    case "colour":
      return <ColourControl path={path} value={value as string} />;
    case "boolean":
      return (
        <input
          id={path}
          type="checkbox"
          checked={value as boolean}
          onChange={(e) => write(e.currentTarget.checked)}
        />
      );
    case "choice":
      return (
        <select
          id={path}
          value={value as string}
          onChange={(e) => write(e.currentTarget.value)}
          style={INPUT}
        >
          {knob.options.map((option) => (
            <option key={option} value={option}>
              {words(option)}
            </option>
          ))}
        </select>
      );
    case "set": {
      const on = new Set(value as readonly string[]);
      const options = [...new Set([...offeredOf(path), ...on])];
      return options.length ? (
        <span style={{ display: "flex", flexWrap: "wrap", gap: "2px 8px", maxWidth: 250 }}>
          {options.map((option) => (
            <label key={option} style={{ whiteSpace: "nowrap" }}>
              <input
                type="checkbox"
                checked={on.has(option)}
                onChange={(e) =>
                  write(options.filter((o) => (o === option ? e.currentTarget.checked : on.has(o))))
                }
              />{" "}
              {offeredLabel(path, option)}
            </label>
          ))}
        </span>
      ) : (
        <span style={{ opacity: 0.55 }}>no context categories</span>
      );
    }
  }
}

type Corner = "tl" | "tr" | "bl" | "br";
const CORNER = "pe.knobs.corner";
const stored = (): Corner => {
  try {
    return (localStorage.getItem(CORNER) as Corner | null) ?? "br";
  } catch {
    return "br";
  }
};

export default function KnobsFloater(): ReactNode {
  useSyncExternalStore(subscribe, knobVersion, knobVersion);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [said, setSaid] = useState("");
  const [corner, setCorner] = useState(stored);
  useKeys(
    [{ chord: "Control+Alt+K", label: "knobs", run: () => setOpen((was) => !was) }],
    undefined,
    {
      ignoreInputs: false,
    },
  );
  /** Released over another quarter of the window, the floater moves to that corner. */
  const move = (e: PointerEvent<HTMLElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.onpointerup = (up) => {
      const next =
        `${up.clientY < innerHeight / 2 ? "t" : "b"}${up.clientX < innerWidth / 2 ? "l" : "r"}` as Corner;
      setCorner(next);
      try {
        localStorage.setItem(CORNER, next);
      } catch {}
    };
  };
  const modules = knobModules();
  if (!modules.length) return null;
  const changed = changedCount();
  const standIns = modules.flatMap((module) =>
    moduleEdits(module).flatMap(({ knob, value }) =>
      isStandIn(knob) ? [`${knob.label} (${words(String(value))})`] : [],
    ),
  );
  const standInStatus = standIns.length ? `Stand-ins active · ${standIns.join(", ")}` : "";
  // A fixed badge always covers some pane's corner (Manual D: the ledger's). Collapsed and clean,
  // the floater draws nothing and Ctrl+Alt+K opens it; the badge shows only while overrides are
  // live, because then the page is not the shipped look and must say so.
  if (!open && !changed) return null;
  if (!open)
    return (
      <Layer>
        <Floater corner={corner} label="knobs">
          <button
            type="button"
            style={{ ...BUTTON, ...TOOL, padding: "3px 10px", whiteSpace: "normal" }}
            onClick={() => setOpen(true)}
          >
            knobs · {changed} changed
            {standInStatus && <span style={{ display: "block" }}>{standInStatus}</span>}
          </button>
        </Floater>
      </Layer>
    );
  const groups = modules.flatMap(({ name, source, spec }) =>
    Object.entries(spec).flatMap(([group, knobs]) => {
      const entries = Object.entries(knobs).filter(
        ([key, knob]) =>
          (!onlyChanged || overrideOf(`${name}.${group}.${key}`) !== undefined) &&
          `${name} ${words(group)} ${key} ${knob.label}`
            .toLowerCase()
            .includes(query.toLowerCase()),
      );
      return entries.length ? [{ name, source, group, entries }] : [];
    }),
  );
  const copy = (text: string, message: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => setSaid(message))
      .catch((e: unknown) => setSaid(`copy failed: ${String(e)}`));
  };
  return (
    <Layer>
      <Floater
        corner={corner}
        label="Development knobs"
        resize={{ key: "pe.knobs.size", min: [300, 240], max: [1200, 1600] }}
      >
        <div
          data-knobs=""
          role="region"
          aria-label="Development knobs"
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") setOpen(false);
          }}
          style={{ ...TOOL, height: "100%", overflow: "auto", padding: "0 10px 10px" }}
        >
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 1,
              background: TOOL.background,
              padding: "8px 0",
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <strong style={{ flex: 1, cursor: "move", touchAction: "none" }} onPointerDown={move}>
                knobs · {changed} changed
              </strong>
              <button
                type="button"
                style={BUTTON}
                disabled={!changed}
                onClick={() => copy(verdictText(), "copied verdict")}
              >
                Copy verdict
              </button>
              <button
                type="button"
                style={BUTTON}
                disabled={!changed}
                onClick={() => copy(copyText(), `copied ${changed} for defaults`)}
              >
                Copy defaults diff
              </button>
              <button type="button" style={BUTTON} disabled={!changed} onClick={() => resetKnob()}>
                Reset all
              </button>
              <button
                type="button"
                style={BUTTON}
                onClick={() => setOpen(false)}
                aria-label="Close knobs"
              >
                ×
              </button>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
              <input
                aria-label="Find knob"
                type="search"
                placeholder="Find knob…"
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                style={{ ...INPUT, flex: 1 }}
              />
              <label>
                <input
                  type="checkbox"
                  checked={onlyChanged}
                  onChange={(e) => setOnlyChanged(e.currentTarget.checked)}
                />{" "}
                changed
              </label>
            </div>
            {standInStatus && <div>{standInStatus}</div>}
            <div style={{ opacity: 0.6 }}>
              dev only · edits survive reload in this tab · orange waits for release
            </div>
            <div role="status">{said}</div>
          </div>
          {!groups.length && <div>No matching knobs</div>}
          {groups.map(({ name, source, group, entries }) => (
            <details
              key={`${name}.${group}`}
              open={query || onlyChanged ? true : undefined}
              style={{ borderTop: "1px solid #d4ff3a44", padding: "4px 0" }}
            >
              <summary style={{ cursor: "pointer", padding: "3px 0" }}>
                {name} / {words(group)}
                <span style={{ opacity: 0.55 }}> · {entries.length}</span>
              </summary>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 6,
                }}
              >
                <span style={{ opacity: 0.5, overflowWrap: "anywhere" }}>
                  {source.split("/").slice(-2).join("/")}
                </span>
                <button
                  type="button"
                  style={BUTTON}
                  aria-label={`Reset ${name}.${group}`}
                  onClick={() => resetKnob(`${name}.${group}`)}
                >
                  Reset group
                </button>
              </div>
              {entries.map(([key, knob]) => {
                const path = `${name}.${group}.${key}`;
                const held = overrideOf(path) !== undefined;
                return (
                  <div
                    key={path}
                    data-knob={path}
                    style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 30 }}
                  >
                    <label
                      htmlFor={path}
                      style={{
                        flex: 1,
                        minWidth: 90,
                        fontWeight: held ? 700 : 400,
                        color: knob.cost === "refetch" ? "#ffb44d" : "inherit",
                      }}
                    >
                      {knob.label}
                    </label>
                    {isStandIn(knob) && <span>[stand-in]</span>}
                    <Control path={path} knob={knob} />
                    <button
                      type="button"
                      style={BUTTON}
                      disabled={!held}
                      onClick={() => resetKnob(path)}
                      aria-label={`Reset ${path}`}
                    >
                      ↺
                    </button>
                  </div>
                );
              })}
            </details>
          ))}
        </div>
      </Floater>
    </Layer>
  );
}

/** The top layer over the whole window, pressed through but for the floater: no z-order to pick. */
const Layer = ({ children }: { children: ReactNode }) => (
  <div
    popover="manual"
    ref={(el) => void (el?.matches(":popover-open") || el?.showPopover())}
    className="pointer-events-none inset-0 size-full *:pointer-events-auto"
    style={{ background: "none" }}
  >
    {children}
  </div>
);
