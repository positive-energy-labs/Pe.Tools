import { useState } from "react";
import { browserAddress } from "#/route/url";
import { z } from "zod";
import { Button, Switcher } from "@pe/ui/write";
import { BookOpen, Pin, Link, Trash2 } from "lucide-react";
import { PRESETS } from "#/scene/presets";
import { Stage, full, pose } from "./stage";
import { Coverage, Range, Section, Title, useCamera } from "./controls";
import { center, line, obstacles, solve, options } from "./garage";

const world = obstacles();
const defaults = {
  camera: pose(),
  clip: full,
  ghost: true,
  subject: 2,
  context: "all",
  pins: [
    { object: 0, text: "Beam underside" },
    { object: 2, text: "Tray crossing" },
  ],
};
const schema = z.object({
  camera: z.object({
    yaw: z.number(),
    elev: z.number().min(0).max(90),
    scale: z.number().min(0.4).max(5),
    dx: z.number(),
    dy: z.number(),
  }),
  clip: z
    .object({
      left: z.number().min(-1).max(32),
      right: z.number().min(0).max(33),
      top: z.number().min(1).max(14),
      bottom: z.number().min(0).max(13),
    })
    .refine((c) => c.left < c.right && c.bottom < c.top),
  ghost: z.boolean(),
  subject: z.number().int().min(0).max(3),
  context: z.enum(["all", "structural", "subject"]),
  pins: z
    .array(
      z.object({
        object: z
          .number()
          .int()
          .min(0)
          .max(world.length - 1),
        text: z.string().min(1).max(36),
      }),
    )
    .max(6),
});
export function decode(s?: string) {
  if (!s?.startsWith("eg1.")) return;
  try {
    return schema.parse(JSON.parse(s.slice(4)));
  } catch {
    return;
  }
}
function address(recipe: typeof defaults) {
  const scene = "eg1." + JSON.stringify(schema.parse(recipe));
  const url = browserAddress();
  url.search = "";
  url.hash = "";
  url.searchParams.set("variant", "c");
  url.searchParams.set("picture", scene);
  let hash = 2166136261;
  for (const ch of scene) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return { href: url.href, id: (hash >>> 0).toString(16).padStart(8, "0") };
}
const presets = [
  { name: "Beam crossing", ...defaults },
  {
    name: "Overhead plan",
    ...defaults,
    subject: 1,
    camera: pose("Plan"),
    pins: [{ object: 1, text: "Ceiling joist" }],
  },
  {
    name: "Riser section",
    ...defaults,
    subject: 3,
    camera: pose("Elevation"),
    clip: { left: 4, right: 26, bottom: 3, top: 13 },
    ghost: false,
    pins: [{ object: 3, text: "Supply riser" }],
  },
];
export function Studio({ picture }: { picture?: string }) {
  const source = decode(picture);
  const original = source ?? defaults;
  const { stage, bar } = useCamera(original.camera);
  const [clip, crop] = useState(original.clip),
    [pins, annotate] = useState(original.pins),
    [context, setContext] = useState<string>(original.context),
    [ghost, toggle] = useState(original.ghost),
    [subject, focus] = useState(original.subject);
  const [object, pick] = useState(0),
    [draft, write] = useState(""),
    [mismatch, refuse] = useState(false),
    [split, show] = useState(true),
    [copied, mark] = useState(""),
    [saved, save] = useState<string[]>([]);
  const recipe = { camera: stage.camera, clip, ghost, subject, context, pins };
  const { id, href } = address(recipe);
  function recall(r: typeof defaults) {
    stage.change(r.camera);
    crop(r.clip);
    toggle(r.ghost);
    focus(r.subject);
    setContext(r.context);
    annotate(r.pins);
    refuse(false);
  }
  const route = solve(line(subject), world);
  const target = world[object];
  const marks = pins.map(({ object, text }, i) => ({
    at: center(world[object]),
    text: i + 1 + " · " + text,
    offset: [i % 2 ? 25 : -24, -50 - (i % 3) * 12] as [number, number],
  }));
  const scene = {
    ...stage,
    clip,
    route,
    world,
    marks,
    ghost: ghost && !mismatch ? solve(line(0), world) : undefined,
  };
  const add = () => {
    if (draft.trim() && pins.length < 6) {
      annotate([...pins, { text: draft.trim(), object }]);
      write("");
    }
  };
  return (
    <div className="as-page">
      <Title name="Picture studio" icon={<BookOpen size={19} />}>
        <Coverage />
        <Button
          refusal={mismatch ? "Resolve frame mismatch first" : undefined}
          label={saved.includes(id) ? "Saved locally" : "Save recipe"}
          onPress={() => {
            localStorage.setItem("astra." + id, href);
            save((v) => [...new Set([...v, id])]);
          }}
        />
        <Button
          icon={<Link size={13} />}
          label={copied === href ? "Copied" : "Copy link"}
          kind="commit"
          refusal={mismatch ? "Resolve frame mismatch first" : undefined}
          onPress={() => {
            void navigator.clipboard.writeText(href).then(
              () => mark(href),
              () => mark("failed"),
            );
          }}
        />
      </Title>
      <div className="as-studio">
        <aside data-ground="recess" className="as-rail">
          <section>
            <Section name="Recipes">
              <span className="font-mono">EG1 / {id}</span>
            </Section>
            {presets.map((r) => (
              <Button
                data-recipe=""
                label={r.name}
                key={r.name}
                kind="quiet"
                onPress={() => recall(r)}
              >
                <svg width="58" height="36" aria-hidden="true">
                  <rect
                    x="2"
                    y="3"
                    width="54"
                    height="30"
                    fill="var(--page)"
                    stroke="var(--edge)"
                  />
                  <path d="M14 4V32M26 4V32M38 4V32" stroke="var(--line)" />
                  <polyline
                    points={line(r.subject)
                      .map(([x, y, z]) => [x * 1.6 + 3, 32 - y * 1.5 - (z - 10) * 3].join(","))
                      .join(" ")}
                    fill="none"
                    stroke="var(--viz-1)"
                    strokeWidth="2"
                  />
                </svg>
                <span>
                  {r.name}
                  <span className="block text-ink-2">
                    {options[r.subject].name} · {r.ghost ? "ghost" : "solid"}
                  </span>
                </span>
              </Button>
            ))}
            {Object.keys(localStorage)
              .filter((k) => k.startsWith("astra."))
              .map((k) => {
                const url = localStorage.getItem(k);
                if (!url) return null;
                const read = decode(new URL(url).searchParams.get("picture") ?? undefined);
                return (
                  read && (
                    <Button key={k} label={"Saved · " + k.slice(6)} onPress={() => recall(read)} />
                  )
                );
              })}
            {picture && !source && <p data-tone="alarm">Invalid recipe · default restored</p>}
          </section>
          <section>
            <Section name="Section box">
              <Button kind="quiet" label="Full room" onPress={() => crop(full)} />
            </Section>
            <Range
              name="West"
              value={clip.left}
              min={-1}
              max={clip.right - 1}
              change={(left) => crop({ ...clip, left })}
            />
            <Range
              name="East"
              value={clip.right}
              min={clip.left + 1}
              max={33}
              change={(right) => crop({ ...clip, right })}
            />
            <Range
              name="Cut plane"
              value={clip.top}
              min={clip.bottom + 1}
              max={14}
              step={0.25}
              change={(top) => crop({ ...clip, top })}
            />
            <Range
              name="Base"
              value={clip.bottom}
              min={0}
              max={clip.top - 1}
              step={0.25}
              change={(bottom) => crop({ ...clip, bottom })}
            />
          </section>
          <section>
            <Section name="Context" />
            {PRESETS.filter((r) => ["all", "structural", "subject"].includes(r.value)).map((r) => (
              <Button
                kind="quiet"
                key={r.value}
                label={r.label}
                pressed={context === r.value}
                onPress={() => setContext(r.value)}
              />
            ))}
            <div className="as-row">
              <Button label="Ghost before" pressed={ghost} onPress={() => toggle(!ghost)} />
              <Button label="Frame mismatch" pressed={mismatch} onPress={() => refuse(!mismatch)} />
            </div>
            {mismatch && (
              <p role="alert" data-tone="alarm">
                Overlay refused · frame identity differs
              </p>
            )}
          </section>
        </aside>
        <div className="as-stack">
          <div className="as-bar">
            {bar}
            <span className="as-grow" />
            <Switcher
              label="Focus"
              value={options[subject].name}
              options={options.map((o) => ({ value: o.name, label: o.name }))}
              onChange={(v) => focus(options.findIndex((o) => o.name === v))}
            />
            <Button label="Split" pressed={split} onPress={() => show(!split)} />
          </div>
          <div className="as-spread" data-ground="desk">
            {["Human", ...(split ? ["Pea"] : [])].map((who) => (
              <section key={who} data-ground="page">
                <div className="as-bar">
                  <h2 className="text-title" data-tone={who === "Pea" ? "pea" : undefined}>
                    What {who} sees
                  </h2>
                  <span className="as-grow" />
                  <span>{who === "Pea" ? "Focus + nearest obstacle" : "Editable context"}</span>
                </div>
                <div className="as-canvas">
                  <Stage
                    {...scene}
                    context={who === "Pea" ? "subject" : context}
                    selected={
                      who === "Pea"
                        ? route.nearest.o.name
                        : context === "all"
                          ? target.name
                          : undefined
                    }
                    pick={(name) => {
                      const i = world.findIndex((o) => o.name === name);
                      if (i >= 0) pick(i);
                    }}
                    marks={
                      who === "Pea"
                        ? marks.filter((_, i) => world[pins[i].object] === route.nearest.o)
                        : marks
                    }
                  />
                </div>
                <div className="as-bar">
                  <span>
                    {who === "Pea" ? route.nearest.o.name : "SA-7 · " + options[subject].name}
                  </span>
                  <span className="as-grow" />
                  <span className="font-mono">
                    {who === "Pea"
                      ? route.nearest.distance.toFixed(2) + " ft · UNKNOWN"
                      : ghost && !mismatch
                        ? "Dashed · Balanced"
                        : "Single frame"}
                  </span>
                </div>
              </section>
            ))}
          </div>
          <div className="as-board">
            <section>
              <Section name="Pin to element">
                <span>{pins.length} / 6</span>
              </Section>
              <select
                aria-label="Anchor"
                value={object}
                onChange={(e) => pick(+e.target.value)}
                data-control="framed"
              >
                {world.map((o, i) => (
                  <option key={i} value={i}>
                    {o.name}
                  </option>
                ))}
              </select>
              <form
                className="as-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  add();
                }}
              >
                <label data-control="" className="as-grow">
                  <input
                    aria-label="Callout text"
                    placeholder="Add a field note"
                    maxLength={36}
                    value={draft}
                    onChange={(e) => write(e.target.value)}
                  />
                </label>
                <Button
                  type="submit"
                  label="Pin"
                  icon={<Pin size={13} />}
                  refusal={
                    !draft.trim()
                      ? "Enter a note"
                      : pins.length === 6
                        ? "Remove a note first"
                        : undefined
                  }
                />
              </form>
            </section>
            <section>
              <Section name="Annotations" />
              {pins.length === 0 && <p>No annotations · select an element to pin a note</p>}
              {pins.map((pin, i) => (
                <div className="as-row" key={i}>
                  <Button
                    label={i + 1 + " · " + pin.text}
                    pressed={object === pin.object}
                    kind="quiet"
                    onPress={() => pick(pin.object)}
                  />
                  <span className="as-grow" />
                  <Button
                    label={"Remove " + pin.text}
                    iconOnly
                    kind="quiet"
                    icon={<Trash2 size={13} />}
                    onPress={() => annotate(pins.filter((_, n) => n !== i))}
                  />
                </div>
              ))}
            </section>
            <section>
              <Section name="Recipe address" />
              {mismatch ? (
                <span data-tone="alarm">Frame refused</span>
              ) : (
                <a className="font-mono underline" href={href}>
                  Open {id} ↗
                </a>
              )}
              <p>host-internal-ft · paired camera</p>
              <p>Fixture frame · East Garage 01</p>
              {copied === "failed" && <p>Clipboard unavailable · use the link</p>}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
