/**
 * Spec authoring for people who do not live in JSON: the outline (fragments as blocks, fields as
 * rows, drag to reorder), the same text in CodeMirror with the schema's completions, and the plan
 * that says what applying it would do to the open project.
 */
import { useId, useMemo, useState, type ReactNode } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import { Menu, useCollection, type Node } from "@pe/ui/list";
import { Sortable } from "@pe/ui/tactile";
import { Button, Cell, Chip } from "@pe/ui/write";
import { CATEGORIES, PARAMS, TEMPLATES, UNITS } from "./fixtures/project.ts";
import { applySpecs, hasParam, planFor, setText, useWork } from "./model.ts";
import {
  LIBRARY,
  SCHEMAS,
  fragmentFields,
  fragmentOf,
  headerOf,
  includeEntry,
  isInclude,
  specOf,
  usersOf,
  withFields,
  type FieldEntry,
  type FieldSpec,
  type LibraryEntry,
  type Plan,
  type SpecKind,
  type Texts,
} from "./spec.ts";

export const kindOf = (path: string): SpecKind =>
  path.startsWith("_fields/") ? "fragment" : path.startsWith("batch/") ? "batch" : "schedule";

/** The firm library plus specs captured in this session. */
export const libraryOf = (
  texts: Texts,
): readonly (LibraryEntry | (Omit<LibraryEntry, "source"> & { source: "captured" }))[] => [
  ...LIBRARY,
  ...Object.keys(texts)
    .filter((path) => !LIBRARY.some((e) => e.path === path))
    .map((path) => ({ path, kind: kindOf(path), source: "captured" as const })),
];

const entriesOf = (texts: Texts, path: string): readonly FieldEntry[] | null =>
  kindOf(path) === "fragment"
    ? fragmentFields(texts, path.slice(8))
    : (specOf(texts, path)?.Fields ?? null);

const writeEntries = (texts: Texts, path: string, entries: readonly FieldEntry[]) =>
  setText(
    path,
    kindOf(path) === "fragment"
      ? JSON.stringify({ Items: entries }, null, 2)
      : withFields(texts[path]!, entries),
  );

type Addable =
  | { readonly head: string }
  | { readonly include: string }
  | { readonly param: string };

/** A spec as blocks. An `$include` is one block that opens to show what it brings; a field is one row. */
export function SpecOutline({ path, onOpen }: { path: string; onOpen?: (path: string) => void }) {
  const s = useWork();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const entries = entriesOf(s.texts, path);
  const taken = useMemo(
    () =>
      new Set(
        (entries ?? []).map((e) => (isInclude(e) ? `$${fragmentOf(e.$include)}` : e.ParameterName)),
      ),
    [entries],
  );
  const nodes = useMemo((): Node<Addable>[] => {
    const fragments = LIBRARY.filter(
      (e) => e.kind === "fragment" && !taken.has(`$${e.path.slice(8)}`),
    );
    const params = Object.keys(PARAMS).filter((name) => hasParam(name) && !taken.has(name));
    return [
      ...(kindOf(path) === "schedule" && fragments.length
        ? [
            {
              key: "h:f",
              item: { head: "Fragments" },
              children: fragments.map((e) => ({
                key: `f:${e.path}`,
                item: { include: e.path.slice(8) },
              })),
            },
          ]
        : []),
      {
        key: "h:p",
        item: { head: "Project parameters" },
        children: params.map((name) => ({ key: `p:${name}`, item: { param: name } })),
      },
    ];
  }, [path, taken]);
  const add = useCollection<Addable>({
    nodes,
    mode: "fuzzy",
    text: (a) => ("head" in a ? a.head : "include" in a ? a.include : a.param),
    onPick: (key) => {
      if (!entries) return;
      const entry: FieldEntry = key.startsWith("f:")
        ? includeEntry(key.slice(10))
        : { ParameterName: key.slice(2) };
      writeEntries(s.texts, path, [...entries, entry]);
    },
  });
  if (!entries)
    return (
      <p className="p-gutter" data-tone="caution">
        The text does not parse as a spec. Fix it in JSON.
      </p>
    );
  const patch = (i: number, next: FieldEntry | null) =>
    writeEntries(s.texts, path, next ? entries.with(i, next) : entries.toSpliced(i, 1));
  const ids = entries.map((_, i) => String(i));
  return (
    <div className="grid content-start gap-1">
      <Sortable
        label="Fields in order"
        value={ids}
        onValueChange={(order) =>
          writeEntries(
            s.texts,
            path,
            order.map((id) => entries[Number(id)]!),
          )
        }
      >
        {(id) => {
          const i = Number(id);
          const entry = entries[i];
          if (!entry) return null;
          if (isInclude(entry)) {
            const name = fragmentOf(entry.$include);
            const items = fragmentFields(s.texts, name);
            const shown = open.has(name);
            return (
              <div className="sf-block" data-include="">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    className="sf-fold"
                    data-control="quiet"
                    aria-expanded={shown}
                    aria-label={`${name}: ${items?.length ?? 0} fields`}
                    onClick={() =>
                      setOpen(
                        new Set(shown ? [...open].filter((x) => x !== name) : [...open, name]),
                      )
                    }
                  >
                    <i>›</i>
                  </button>
                  <span className="font-mono text-ink-mute">$include</span>
                  <strong className="font-strong">{name}</strong>
                  <span className="min-w-0 flex-1 truncate text-ink-2">
                    {items ? (
                      items
                        .filter((f) => !f.IsHidden)
                        .map(headerOf)
                        .join(" · ")
                    ) : (
                      <span data-tone="caution">names no fragment</span>
                    )}
                  </span>
                  {onOpen && items && (
                    <Button
                      kind="quiet"
                      label="open"
                      nav="forward"
                      onPress={() => onOpen(`_fields/${name}`)}
                    />
                  )}
                  <Button
                    kind="quiet"
                    iconOnly
                    icon="×"
                    label={`remove ${name}`}
                    onPress={() => patch(i, null)}
                  />
                </div>
                {shown && items && (
                  <ul className="sf-brought">
                    {items.map((f) => (
                      <li key={f.ParameterName}>
                        <FieldFacts field={f} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          }
          return (
            <div className="sf-block flex min-w-0 items-center gap-2">
              <span className="w-40 flex-none">
                <Cell
                  label={`Header of ${entry.ParameterName}`}
                  value={headerOf(entry)}
                  commit={(value) => patch(i, { ...entry, ColumnHeaderOverride: String(value) })}
                />
              </span>
              <span className="min-w-0 flex-1">
                <FieldFacts field={entry} bare />
              </span>
              <Button
                kind="quiet"
                label="hidden"
                pressed={Boolean(entry.IsHidden)}
                hint="A hidden field still sorts, filters and feeds combined columns"
                onPress={() => patch(i, { ...entry, IsHidden: !entry.IsHidden })}
              />
              <Button
                kind="quiet"
                iconOnly
                icon="×"
                label={`remove ${entry.ParameterName}`}
                onPress={() => patch(i, null)}
              />
            </div>
          );
        }}
      </Sortable>
      <div>
        <Menu
          of={add}
          label="Add a field or fragment"
          search
          row={(a) =>
            "head" in a
              ? { title: a.head }
              : "include" in a
                ? { title: a.include, meta: "$include" }
                : {
                    title: <span className="font-mono">{a.param}</span>,
                    meta: PARAMS[a.param]?.home,
                  }
          }
          trigger={(t) => <Button label="add field or fragment" icon="+" {...t} />}
        />
      </div>
    </div>
  );
}

/** One field's facts: its parameter, where it lives, what it combines, how it prints. */
function FieldFacts({ field, bare }: { field: FieldSpec; bare?: boolean }) {
  const param = PARAMS[field.ParameterName];
  const facts: ReactNode[] = [];
  if (field.CombinedParameters)
    facts.push(
      `combines ${field.CombinedParameters.map((p) => p.ParameterName.replace(/^PE_\w_+/, "")).join(" x ")}`,
    );
  else if (field.ParameterName === "Count") facts.push("count");
  else if (!param || param.inProject === false)
    facts.push(<span data-tone="caution">not in this project</span>);
  else facts.push(param.home);
  if (field.HeaderGroup) facts.push(`under ${field.HeaderGroup}`);
  if (field.FormatOptions?.UnitTypeId) facts.push(field.FormatOptions.UnitTypeId);
  if (field.IsHidden && !bare) facts.push("hidden");
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      {!bare && <span className="w-40 flex-none truncate">{headerOf(field)}</span>}
      <span className="truncate font-mono">{field.ParameterName}</span>
      <span className="min-w-0 flex-1 truncate text-ink-2">
        {facts.map((f, i) => (
          <span key={i}>
            {i ? " · " : ""}
            {f}
          </span>
        ))}
      </span>
    </span>
  );
}

/** The same spec as text: Ajv lints it against the schema, and the schema's domains complete it. */
export function SpecJson({ path }: { path: string }) {
  const s = useWork();
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const options = (key: string) =>
    ({
      parameters: ["Count", ...Object.keys(PARAMS).filter(hasParam)],
      categories: CATEGORIES,
      templates: TEMPLATES,
      units: UNITS,
      includes: LIBRARY.filter((e) => e.kind === "fragment").map(
        (e) => `@local/CmdScheduleManager/schedules/${e.path}`,
      ),
      specs: LIBRARY.filter((e) => e.kind === "schedule").map(
        (e) => `${e.path.replace("/", "\\")}.json`,
      ),
    })[key];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <JsonEditor
        aria-label={`${path} as JSON`}
        className="sf-json min-h-0 flex-1 overflow-auto"
        value={s.texts[path] ?? ""}
        onChange={(text) => setText(path, text)}
        schema={SCHEMAS[kindOf(path)]}
        options={options}
        onProblems={setProblems}
      />
      <p
        className="h-row flex-none truncate border-t border-line px-gutter"
        data-tone={problems.length ? "caution" : undefined}
      >
        {problems.length
          ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"} · ${problems[0]!.path || "/"} ${problems[0]!.message}`
          : "valid against the schema"}
      </p>
    </div>
  );
}

const ACTION: Readonly<
  Record<Plan["action"], { word: string; tone?: "done" | "caution" | "pea" }>
> = {
  create: { word: "create" },
  update: { word: "update" },
  match: { word: "matches", tone: "done" },
  invalid: { word: "invalid", tone: "caution" },
};

/** One word for what applying a spec would do. */
export const PlanWord = ({ plan }: { plan: Plan }) => (
  <span className="flex flex-none items-baseline gap-1" data-tone={ACTION[plan.action].tone}>
    <span
      className={plan.action === "create" || plan.action === "update" ? "font-strong" : undefined}
    >
      {ACTION[plan.action].word}
      {plan.action === "update" ? ` ${plan.diffs.length}` : ""}
    </span>
    {plan.missing.length > 0 && plan.action !== "invalid" && (
      <span data-tone="caution" className="font-mono">
        −{plan.missing.length}
      </span>
    )}
  </span>
);

/** What applying one spec would do to the project, line by line, and the button that does it. */
export function PlanView({ path }: { path: string }) {
  const s = useWork();
  const plan = planFor(s, path);
  const users = kindOf(path) === "fragment" ? usersOf(s.texts, path.slice(8)) : [];
  if (kindOf(path) === "fragment") {
    const plans = users
      .map((u) => planFor(s, u))
      .filter((x) => x.action === "update" || x.action === "create");
    return (
      <div className="grid content-start gap-2">
        <p>
          Included by <strong className="font-strong">{users.length}</strong> schedule specs. An
          edit here changes every one.
        </p>
        <ul className="grid gap-px">
          {users.map((u) => (
            <li key={u} className="flex items-baseline justify-between gap-2">
              <span className="truncate">{planFor(s, u).name}</span>
              <PlanWord plan={planFor(s, u)} />
            </li>
          ))}
        </ul>
        <ApplyButton
          paths={plans.map((x) => x.path)}
          label={`apply to ${plans.length} schedules`}
        />
      </div>
    );
  }
  return (
    <div className="grid content-start gap-2">
      <p className="flex items-baseline gap-2">
        <PlanWord plan={plan} />
        <span className="text-ink-2">
          {plan.action === "create" && `${plan.fields} fields, a new schedule in this project`}
          {plan.action === "update" && "the project’s schedule differs from the spec"}
          {plan.action === "match" && "the project’s schedule is the spec"}
        </span>
      </p>
      {plan.diffs.length > 0 && (
        <ul className="grid gap-px font-mono">
          {plan.diffs.map((d, i) => (
            <li key={i} className="flex gap-2">
              <span className="w-14 flex-none text-ink-2">{d.kind}</span>
              <span className="min-w-0 truncate">{d.says}</span>
            </li>
          ))}
        </ul>
      )}
      {plan.missing.length > 0 && (
        <div data-tone="caution" className="grid gap-px">
          <p>
            {plan.action === "invalid"
              ? "Cannot apply:"
              : "Not in this project; these fields are skipped:"}
          </p>
          {plan.missing.map((m) => (
            <p key={m} className="font-mono">
              {m}
            </p>
          ))}
        </div>
      )}
      <ApplyButton
        paths={plan.action === "create" || plan.action === "update" ? [path] : []}
        label={plan.action === "create" ? "create in project" : "update project"}
      />
    </div>
  );
}

/** Apply specs to the project: the plan is the review, the receipt is the outcome. */
export function ApplyButton({ paths, label }: { paths: readonly string[]; label: string }) {
  const s = useWork();
  const id = useId().replace(/[^a-z0-9]/gi, "");
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Button
        name={`--pe.proto.schedules.apply.${id}`}
        kind="commit"
        label={label}
        refusal={paths.length ? null : "Nothing to apply: the project already matches"}
        plan={() => {
          const plans = paths.map((path) => planFor(s, path));
          return {
            sentence: `Apply ${paths.length} ${paths.length === 1 ? "spec" : "specs"} to the open project. Cell values are never touched.`,
            rows: [
              ...plans.slice(0, 10).map((plan) => (
                <span key={plan.path} className="flex justify-between gap-3">
                  <span className="truncate">{plan.name}</span>
                  <PlanWord plan={plan} />
                </span>
              )),
              ...(plans.length > 10 ? [`and ${plans.length - 10} more`] : []),
            ],
            apply: () => {
              const receipt = applySpecs(paths);
              return {
                kind: receipt.ok ? "ok" : "refused",
                text: receipt.says,
                detail: receipt.lines.join("\n"),
              };
            },
          };
        }}
      />
    </span>
  );
}

export const SourceChip = ({ source }: { source: LibraryEntry["source"] | "captured" }) =>
  source === "sample" ? null : (
    <Chip
      dashed
      hint={
        source === "captured"
          ? "Captured from the project in this session"
          : "A stand-in written for this prototype, not a firm file"
      }
    >
      {source === "captured" ? "captured" : "stand-in"}
    </Chip>
  );
