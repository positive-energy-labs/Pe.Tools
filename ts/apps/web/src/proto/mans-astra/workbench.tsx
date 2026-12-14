import { useEffect, useState } from "react";
import { Button, Switcher } from "@pe/ui/write";
import { DraftingCompass } from "lucide-react";
import { isZone, seed } from "./fixtures";
import type { Desk } from "./domain";
import { Sizing } from "./sizing";
import { Reconcile } from "./reconcile";
import { Flow } from "./flow";
import { Air } from "./air";
import "./workbench.css";

const names = ["Sizing", "Reconcile", "Design flow", "Air paths"];
const ids = ["a", "b", "c", "d"];
export function Workbench({ variant, change }: { variant: string; change: (v: string) => void }) {
  const [projects, save] = useState(() => [seed(false), seed(true)]);
  const [index, switchTo] = useState(variant === "b" || variant === "d" ? 1 : 0);
  const p = projects[index];
  const edit: Desk["edit"] = (patch, note) =>
    save((old) =>
      old.map((a, i) =>
        i === index ? { ...a, ...patch, ...(note ? { history: [note, ...a.history] } : {}) } : a,
      ),
    );
  const d: Desk = {
    p,
    edit,
    select: (tag) =>
      edit({ tag, ...(p.units.some((u) => u.tag === tag && isZone(u)) ? { zone: tag } : {}) }),
    update: (unit, patch, note) =>
      edit({ units: p.units.map((u) => (u === unit ? { ...u, ...patch } : u)) }, note),
    terminal: (r, patch) =>
      edit({ rooms: p.rooms.map((room) => (room === r ? { ...room, ...patch } : room)) }),
  };
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.target instanceof HTMLElement &&
          e.target.closest("input,textarea,select,[contenteditable],[role=slider]"))
      )
        return;
      if (e.key === "/" && variant === "a") {
        e.preventDefault();
        document.querySelector<HTMLInputElement>("[data-mans-astra] input[type=search]")?.focus();
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        change(ids[(ids.indexOf(variant) + (e.key === "ArrowLeft" ? 3 : 1)) % 4]);
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [change, variant]);
  const View = [Sizing, Reconcile, Flow, Air][ids.indexOf(variant)];
  return (
    <div data-mans-astra="" data-ground="page">
      <header className="ms-line" data-ground="artifact">
        <DraftingCompass size={18} />
        <h3>Manual S</h3>
        <Switcher
          label="Project"
          options={[
            { label: "Chadds Ford", value: "0" },
            { label: "Osuri", value: "1" },
          ]}
          value={String(index)}
          onChange={(v) => switchTo(Number(v))}
        />
        <span>
          {p.station} · {p.climate}
        </span>
        <span className="font-mono">
          {p.odt}°F cool　{p.heatDb}°F heat
        </span>
        <span className="ms-end">Project fixtures · Revit simulated · session edits</span>
        <Button
          label="Reset project"
          kind="quiet"
          onPress={() => save((old) => old.map((v, i) => (i === index ? seed(p.austin) : v)))}
        />
      </header>
      <View key={variant === "c" ? variant : index} d={d} />
      <footer data-ground="recess">
        <nav aria-label="Prototype variant">
          {ids.map((id, i) => (
            <Button
              key={id}
              label={id.toUpperCase() + " · " + names[i]}
              kind="quiet"
              pressed={variant === id}
              onPress={() => change(id)}
            />
          ))}
        </nav>
      </footer>
    </div>
  );
}
