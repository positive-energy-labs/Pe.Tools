import type { ReadingState } from "@pe/host-contracts/agent";
import { reasonOf } from "../context.ts";
/** The route owns state, acquisition and layout; these adapters supply pane content. */
import type { ReactNode } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Button, Cell, Chip, Switcher } from "@pe/ui/write";
import { DuctCharts } from "./duct/charts";
import { FACES, type FaceKey } from "./duct/ductulator";
import { Ductulator } from "./duct/wheel";
import { type DuctInput, type DuctResult, materials } from "@pe/ducts-domain/duct-loss-math";
import type { result as ductLossResultHandle } from "@pe/ducts-contract/duct-loss-read";
import type { z } from "zod";

export interface DuctLossPage {
  readonly shape: "round" | "rect";
  readonly a: number;
  readonly b: number;
  readonly cfm: number;
  readonly length: number;
  readonly roughness: number;
  readonly density: number;
  readonly face: FaceKey;
}

export interface DuctLossContext {
  readonly page: {
    readonly read: () => DuctLossPage;
    readonly pose: (patch: Partial<DuctLossPage>) => void;
    readonly query: (patch: Partial<DuctLossPage>) => void;
  };
  readonly value: ReadingState<z.output<(typeof ductLossResultHandle)["data"]>>;
}

const fmt = (n: number, d = 2) => n.toLocaleString("en-US", { maximumFractionDigits: d });

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // L3: decoration sheds before the value. The label lane is capped, so every control ends on one edge.
    <div className="grid grid-cols-[minmax(0,6rem)_minmax(0,1fr)] items-center gap-2">
      <span className="truncate text-ink-2">{label}</span>
      {children}
    </div>
  );
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** A typed number: Enter or blur commits, Escape restores, a refusal keeps the typed text. */
function Num(p: {
  label: string;
  unit?: string;
  value: number;
  onChange: (v: number) => void;
  positive?: boolean;
}) {
  const refused = (text: string) => ({ kind: "refused", text }) as const;
  return (
    <Cell
      label={p.label}
      unit={p.unit}
      value={p.value}
      commit={(typed) => {
        const n = Number(String(typed).trim());
        if (!NUMBER.test(String(typed).trim()) || !Number.isFinite(n))
          return refused("Enter a number; nothing committed");
        if (n < 0 || (p.positive && n === 0))
          return refused(
            `Enter a number ${p.positive ? "greater than" : "at least"} 0; nothing committed`,
          );
        if (n !== p.value) p.onChange(n);
      }}
    />
  );
}

/** The duct material: a menu of the roughness presets; a typed roughness reads as custom. */
function Material(p: { roughness: number; onPick: (roughness: number) => void }) {
  const names = Object.keys(materials) as (keyof typeof materials)[];
  const current = names.find((name) => materials[name] === p.roughness) ?? "custom";
  const of = useCollection({
    nodes: names.map((key) => ({ key, item: key })),
    text: (name) => name,
    selected: new Set([current]),
    onPick: (key) => p.onPick(materials[key as keyof typeof materials]),
  });
  return (
    <Menu
      of={of}
      label="material"
      row={(name) => ({ title: name })}
      trigger={(t) => (
        <Button {...t} label={`material ${current}`} aria-haspopup="listbox">
          <span className="truncate">{current}</span> <span className="text-ink-2">▾</span>
        </Button>
      )}
    />
  );
}

function Out({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
      <span className="text-ink-2">{label}</span>
      <output aria-label={label} className="font-mono">
        {value} {unit && <span className="text-ink-2">{unit}</span>}
      </output>
    </div>
  );
}

const formula = `Δp  = 12 · f · (L / Dₕ) · ρ · (V / 1097)²      in. wg

V   = cfm / A                                  fpm
Dₕ  = 4A / P   (rect: 2ab / (a + b))           in
Re  = 8.56 · Dₕ · V
f'  = 0.11 · (12ε / Dₕ + 68 / Re)^0.25
f   = f'                  if f' ≥ 0.018
    = 0.85 f' + 0.0028    otherwise
Dₑ  = 1.30 (ab)^0.625 / (a + b)^0.25           Huebscher`;

type Body = DuctLossContext;
const pageOf = (ctx: Body) => ctx.page.read();
const setPage = (ctx: Body, patch: Partial<ReturnType<typeof pageOf>>) => {
  const { face, ...query } = patch;
  if (face !== undefined) ctx.page.pose({ face });
  if (Object.keys(query).length) ctx.page.query(query);
};
const result = (ctx: Body): DuctResult | undefined =>
  ctx.value.state === "ready" ? (ctx.value.value.result ?? undefined) : undefined;
const status = (ctx: Body) =>
  ctx.value.state === "ready"
    ? (ctx.value.value.error ?? "Calculating duct loss")
    : reasonOf(ctx.value);

function Wheel(body: Body) {
  const r = result(body);
  if (!r) return <output role="status">{status(body)}</output>;
  const d = pageOf(body);
  if (d.cfm === 0)
    return (
      <output>
        Zero airflow: zero loss and velocity. Enter positive airflow to use the logarithmic wheel.
      </output>
    );
  return (
    <div className="mx-auto aspect-square h-full max-w-full">
      <Ductulator
        face={FACES[d.face]}
        diameter={d.shape === "round" ? d.a : r.equivalentDiameter}
        cfm={d.cfm}
        onDiameter={(a) => setPage(body, { shape: "round", a })}
        onCfm={(cfm) => setPage(body, { cfm: Math.round(cfm) })}
      />
    </div>
  );
}

function Inputs(body: Body) {
  const r = result(body);
  const d = pageOf(body);
  const set = (patch: Partial<DuctInput>) => setPage(body, patch);
  return (
    <div className="flex flex-col gap-gutter text-prose">
      <Switcher
        label="wheel face"
        value={d.face}
        onChange={(face: FaceKey) => setPage(body, { face })}
        options={[
          {
            value: "commercial",
            label: "commercial",
            hint: "3 to 60 in, 30 to 100k cfm, up to 10 in. wg",
          },
          {
            value: "residential",
            label: "residential",
            hint: "4 to 20 in, 20 to 2000 cfm, up to 1 in. wg; wider pitch, finer read",
          },
        ]}
      />
      <section className="flex flex-col gap-2">
        <h2 className="font-strong">Duct</h2>
        <Field label="shape">
          <Switcher
            label="Duct shape"
            value={d.shape}
            onChange={(shape) => set({ shape })}
            options={[
              { value: "round", label: "Round" },
              { value: "rect", label: "Rectangular" },
            ]}
          />
        </Field>
        <Field label={d.shape === "round" ? "diameter" : "width"}>
          <Num
            label={d.shape === "round" ? "diameter" : "width"}
            unit="in"
            positive
            value={d.a}
            onChange={(a) => set({ a })}
          />
        </Field>
        {d.shape === "rect" && (
          <Field label="height">
            <Num label="height" unit="in" positive value={d.b} onChange={(b) => set({ b })} />
          </Field>
        )}
        <Field label="airflow">
          <Num label="airflow" unit="cfm" value={d.cfm} onChange={(cfm) => set({ cfm })} />
        </Field>
        <Field label="length">
          <Num label="length" unit="ft" value={d.length} onChange={(length) => set({ length })} />
        </Field>
        <Field label="material">
          <Material roughness={d.roughness} onPick={(roughness) => set({ roughness })} />
        </Field>
        <Field label="roughness ε">
          <Num
            label="roughness ε"
            unit="ft"
            value={d.roughness}
            onChange={(roughness) => set({ roughness })}
          />
        </Field>
        <Field label="density ρ">
          <Num
            label="density ρ"
            unit="lb/ft³"
            positive
            value={d.density}
            onChange={(density) => set({ density })}
          />
        </Field>
      </section>

      {r ? (
        <section className="flex flex-col gap-2">
          <h2 className="font-strong">Loss</h2>
          <div className="flex flex-wrap gap-1.5 pb-1">
            <Chip hint="Friction loss over the entered length">
              <output aria-label="friction loss">Δp {fmt(r.loss, 3)} in. wg</output>
            </Chip>
            <Chip hint="Friction loss per 100 ft, the friction-chart number">
              <output aria-label="loss per 100 ft">{fmt(r.lossPer100, 3)} in. wg / 100 ft</output>
            </Chip>
          </div>
          <Out label="velocity V" value={fmt(r.velocity, 0)} unit="fpm" />
          <Out label="area A" value={fmt(r.area, 3)} unit="ft²" />
          <Out label="hydraulic diameter Dₕ" value={fmt(r.hydraulicDiameter, 2)} unit="in" />
          {d.shape === "rect" && (
            <Out label="equivalent diameter Dₑ" value={fmt(r.equivalentDiameter, 2)} unit="in" />
          )}
          <Out label="Reynolds Re" value={fmt(r.reynolds, 0)} />
          <Out label="friction factor f" value={fmt(r.friction, 4)} />

          <h2 className="pt-gutter font-strong">Formula</h2>
          <pre className="border border-line p-3 font-mono whitespace-pre-wrap text-ink">
            {formula}
          </pre>
        </section>
      ) : (
        <output role="alert">{status(body)}</output>
      )}
    </div>
  );
}

function Charts(body: Body) {
  const r = result(body);
  if (!r) return <output role="status">{status(body)}</output>;
  const d = pageOf(body);
  if (d.cfm === 0)
    return <output>Zero airflow: zero loss. Enter positive airflow for logarithmic charts.</output>;
  return (
    <DuctCharts
      face={FACES[d.face]}
      cfm={d.cfm}
      diameter={d.shape === "round" ? d.a : r.equivalentDiameter}
      onPick={(next) =>
        setPage(body, {
          ...(next.cfm != null && { cfm: Math.round(next.cfm) }),
          ...(next.diameter != null && {
            shape: "round" as const,
            a: Math.round(next.diameter * 10) / 10,
          }),
        })
      }
    />
  );
}

export const WheelBody = ({ ctx }: { ctx: Body }) => <Wheel {...ctx} />;
export const InputsBody = ({ ctx }: { ctx: Body }) => <Inputs {...ctx} />;
export const ChartsBody = ({ ctx }: { ctx: Body }) => <Charts {...ctx} />;
