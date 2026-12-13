/**
 * Center/Left Authoring Panel: schema-validated `@pe/ui/editor` JsonEditor + Outline toggle
 * with live `$include` expansion preview for Family Patches, Schedule Specs, Batches, and Fragments.
 */
import { useState } from "react";
import { Code, JsonEditor, type Problem } from "@pe/ui/editor";
import { Pane, Section } from "@pe/ui/pane";
import { Button, Chip, Empty, Switcher } from "@pe/ui/write";
import {
  EDITOR_SCHEMAS,
  INCLUDE_EXPANSIONS,
  LEGACY_PATCH_TEXT,
  MAPPING_EXPANSION,
  batchScheduleIds,
  composeSchedule,
  fragmentFieldsOf,
  fragmentNameOf,
  headerOf,
  isIncludeEntry,
  parsePatchDoc,
  scheduleSpecOf,
  type ComposedField,
  type LibraryItem,
  type PatchId,
  type StandardsTexts,
} from "./data.ts";

export interface AuthoringPaneProps {
  readonly item: LibraryItem;
  readonly texts: StandardsTexts;
  readonly onChangeText: (id: string, next: string) => void;
  readonly onSelectItem: (id: string) => void;
  readonly problems: readonly Problem[];
  readonly onProblems: (problems: readonly Problem[]) => void;
}

type AuthorFace = "outline" | "json";

export function AuthoringPane({
  item,
  texts,
  onChangeText,
  onSelectItem,
  problems,
  onProblems,
}: AuthoringPaneProps) {
  const [face, setFace] = useState<AuthorFace>(item.kind === "patch" ? "json" : "outline");
  const text = texts[item.id] ?? "";
  const patchId = item.id.startsWith("patch/") ? (item.id.slice(6) as PatchId) : null;

  return (
    <Pane
      id="r2s-author"
      title={item.kind === "patch" ? `Patch · ${item.title}` : item.title}
      body="flush"
      scroll="clip"
      actions={
        <>
          {item.source !== "sample" && (
            <Chip
              dashed
              hint={
                item.source === "captured"
                  ? "Captured live from Revit via schedule.capture"
                  : "Stand-in authored/generated for prototype coverage"
              }
            >
              {item.source}
            </Chip>
          )}
          <Switcher<AuthorFace>
            label="Authoring view"
            value={face}
            onChange={setFace}
            options={[
              { value: "outline", label: "Outline" },
              { value: "json", label: "JSON" },
            ]}
          />
        </>
      }
    >
      {face === "json" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div data-ground="artifact" className="min-h-0 flex-1 overflow-auto p-1">
            <JsonEditor
              key={item.id}
              aria-label={`${item.title} JSON`}
              className="r2s-json-editor min-h-44"
              value={text}
              schema={EDITOR_SCHEMAS[item.kind]}
              onChange={(next) => onChangeText(item.id, next)}
              onProblems={onProblems}
            />
          </div>
          <div
            className="flex min-h-row flex-none items-center justify-between gap-2 border-t border-line px-gutter"
            data-tone={problems.length > 0 ? "caution" : undefined}
          >
            <span className="min-w-0 truncate font-mono">
              {problems.length > 0
                ? `${problems.length} schema ${problems.length === 1 ? "issue" : "issues"} · ${problems[0]!.path || "/"} ${problems[0]!.message}`
                : "Valid against schema · live plan updates on edit"}
            </span>
          </div>
          {item.kind === "patch" && (
            <div className="max-h-56 flex-none overflow-auto border-t border-line p-gutter">
              <PatchIncludeExpansion text={text} patchId={patchId} onSelectItem={onSelectItem} />
            </div>
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-gutter" data-scroll="">
          {item.kind === "patch" ? (
            <PatchOutline
              text={text}
              patchId={patchId}
              onSelectItem={onSelectItem}
              onEditJson={() => setFace("json")}
            />
          ) : item.kind === "schedule" ? (
            <ScheduleOutline id={item.id} texts={texts} onSelectItem={onSelectItem} />
          ) : item.kind === "fragment" ? (
            <FragmentOutline id={item.id} texts={texts} />
          ) : (
            <BatchOutline id={item.id} texts={texts} onSelectItem={onSelectItem} />
          )}
        </div>
      )}
    </Pane>
  );
}

function PatchOutline({
  text,
  patchId,
  onSelectItem,
  onEditJson,
}: {
  text: string;
  patchId: PatchId | null;
  onSelectItem: (id: string) => void;
  onEditJson: () => void;
}) {
  const parsed = parsePatchDoc(text);
  if (!parsed) {
    return (
      <Empty story="scope" exit="Switch to JSON to fix syntax.">
        Patch JSON does not parse cleanly.
      </Empty>
    );
  }
  return (
    <div className="grid content-start gap-3">
      <Section label="Scope" aside={<Button kind="quiet" label="Edit JSON" onPress={onEditJson} />}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip>
            {parsed.select.families.length > 0
              ? `${parsed.select.families.length} named families`
              : `${(parsed.select.categories ?? ["All Mechanical"]).join(", ")}`}
          </Chip>
          <Chip>
            {parsed.run.transaction === "single" ? "single transaction" : "per-family transaction"}
          </Chip>
          {parsed.patch.clean && <Chip>clean</Chip>}
          {parsed.patch.sort && <Chip>sort</Chip>}
        </div>
      </Section>

      <Section label="1 · Share (Parameters & Prefixes)">
        <div className="grid gap-1 font-mono">
          {parsed.patch.sharedParameters.includePrefixes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-ink-2">prefixes:</span>
              {parsed.patch.sharedParameters.includePrefixes.map((pref) => (
                <Chip key={pref}>{pref}*</Chip>
              ))}
            </div>
          )}
          {parsed.patch.sharedParameters.include.map((inc) => (
            <div key={inc} className="r2s-include-line">
              <span className="truncate">{inc}</span>
            </div>
          ))}
          {parsed.patch.sharedParameters.exclude.length > 0 && (
            <div className="text-ink-2">
              exclude {parsed.patch.sharedParameters.exclude.length} rules
            </div>
          )}
        </div>
      </Section>

      <Section label="3 · Set (Formulas & Fixed Values)">
        {parsed.patch.set.length === 0 ? (
          <p className="text-ink-2">No global assignments in this patch.</p>
        ) : (
          <ul className="grid gap-1 font-mono">
            {parsed.patch.set.map((s) => (
              <li key={s.parameter} className="border-b border-line pb-1">
                <div className="font-strong">{s.parameter}</div>
                <div className="truncate text-ink-2">
                  {s.formula ? `ƒ ${s.formula}` : `= "${s.value}"`}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section label="4 · Wire (Electrical Connector)">
        {parsed.patch.connectors.length === 0 ? (
          <p className="text-ink-2">No connector wiring configured.</p>
        ) : (
          parsed.patch.connectors.map((c, idx) => (
            <div key={idx} className="grid gap-1 font-mono">
              <div className="text-ink-2">
                {c.domain} · {c.system}
              </div>
              {Object.entries(c.wire).map(([slot, param]) => (
                <div
                  key={slot}
                  className="flex items-baseline justify-between gap-2 border-b border-line py-0.5"
                >
                  <span className="text-ink-2">{slot}</span>
                  <span>← {param}</span>
                </div>
              ))}
            </div>
          ))
        )}
      </Section>

      <PatchIncludeExpansion text={text} patchId={patchId} onSelectItem={onSelectItem} />
    </div>
  );
}

function PatchIncludeExpansion({
  text,
  patchId,
  onSelectItem,
}: {
  text: string;
  patchId: PatchId | null;
  onSelectItem: (id: string) => void;
}) {
  const parsed = parsePatchDoc(text);
  const includes = parsed
    ? [
        ...parsed.patch.sharedParameters.include,
        ...parsed.patch.sharedParameters.exclude,
        ...parsed.patch.map,
      ]
        .filter((x) => x.startsWith("$include:"))
        .map((x) => x.slice("$include:".length))
    : [];

  return (
    <div className="grid gap-2">
      <Section
        label="Live $include Expansion"
        aside={
          <Chip
            dashed
            hint="Global include files live outside the sample folder; expansion shows resolved rules"
          >
            {includes.length} includes
          </Chip>
        }
      >
        <div className="grid gap-2">
          {includes.map((inc) => {
            const expanded = INCLUDE_EXPANSIONS[inc];
            return (
              <div key={inc} className="r2s-block" data-include="">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate font-mono font-strong">{inc}</span>
                  <span className="shrink-0 font-mono text-ink-2">
                    {expanded ? `${expanded.length} rules` : "unresolved"}
                  </span>
                </div>
                {inc.includes("mapping-data") ? (
                  <ul className="mt-1 grid gap-0.5">
                    {MAPPING_EXPANSION.slice(0, 7).map((m) => (
                      <li
                        key={m.to}
                        className="flex items-baseline gap-1.5 border-b border-line py-0.5 font-mono"
                      >
                        <span className="shrink-0">{m.to}</span>
                        <span className="text-ink-mute">←</span>
                        <span className="min-w-0 flex-1 truncate text-ink-2">
                          {m.from.join(" · ")}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : expanded ? (
                  <div className="mt-1 flex flex-wrap gap-1 font-mono">
                    {expanded.map((p) => (
                      <Chip key={p}>{p}</Chip>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-ink-2">Capability contracts:</span>
            <Button
              kind="quiet"
              label="Electrical"
              nav="forward"
              onPress={() => onSelectItem("_fields/Electrical")}
            />
            <Button
              kind="quiet"
              label="Physical"
              nav="forward"
              onPress={() => onSelectItem("_fields/Physical Characteristics")}
            />
            {patchId === "HP" && (
              <Button
                kind="quiet"
                label="HP Efficiency"
                nav="forward"
                onPress={() => onSelectItem("_fields/HP Efficiency")}
              />
            )}
          </div>
        </div>
      </Section>

      {patchId && LEGACY_PATCH_TEXT[patchId] && (
        <details className="text-ink-2">
          <summary className="cursor-pointer py-1">
            Source firm CmdFFMigrator JSON ({patchId}.json)
          </summary>
          <Code code={LEGACY_PATCH_TEXT[patchId]} lang="json" lines={24} />
        </details>
      )}
    </div>
  );
}

function ScheduleOutline({
  id,
  texts,
  onSelectItem,
}: {
  id: string;
  texts: StandardsTexts;
  onSelectItem: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(["Electrical"]));
  const spec = scheduleSpecOf(texts, id);
  const composed = composeSchedule(texts, id);

  if (!spec || !composed) {
    return (
      <Empty story="scope" exit="Switch to JSON to fix syntax.">
        Schedule spec does not parse.
      </Empty>
    );
  }

  const toggle = (name: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div className="grid content-start gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip>{composed.category}</Chip>
        <Chip>{composed.template ?? "No template"}</Chip>
        <Chip>{composed.itemized ? "Itemized" : "Grouped"}</Chip>
        <Chip>{composed.fields.length} resolved cols</Chip>
      </div>

      <Section label="Composed Column Ribbon">
        <ComposedRibbon fields={composed.fields} />
      </Section>

      <Section label="Fields & $include Blocks">
        <div className="grid gap-1">
          {spec.Fields.map((entry, idx) => {
            if (isIncludeEntry(entry)) {
              const name = fragmentNameOf(entry.$include);
              const items = fragmentFieldsOf(texts, name);
              const isOpen = expanded.has(name);
              return (
                <div key={`inc:${name}:${idx}`} className="r2s-block" data-include="">
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      className="r2s-fold"
                      data-control="quiet"
                      aria-expanded={isOpen}
                      onClick={() => toggle(name)}
                    >
                      <i>›</i>
                    </button>
                    <span className="font-mono text-ink-mute">$include</span>
                    <strong className="shrink-0 font-strong">{name}</strong>
                    <span className="min-w-0 flex-1 truncate text-ink-2">
                      {items
                        ? items
                            .filter((f) => !f.IsHidden)
                            .map(headerOf)
                            .join(" · ")
                        : "unresolved fragment"}
                    </span>
                    {items && (
                      <Button
                        kind="quiet"
                        nav="forward"
                        label="open"
                        onPress={() => onSelectItem(`_fields/${name}`)}
                      />
                    )}
                  </div>
                  {isOpen && items && (
                    <ul className="r2s-brought">
                      {items.map((f) => (
                        <li
                          key={f.ParameterName}
                          className="flex items-baseline justify-between gap-2 border-b border-line py-0.5"
                        >
                          <span className="truncate">{headerOf(f)}</span>
                          <span className="shrink-0 font-mono text-ink-2">
                            {f.ParameterName}
                            {f.IsHidden ? " · hidden" : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            }
            return (
              <div
                key={`field:${entry.ParameterName}:${idx}`}
                className="r2s-block flex min-w-0 items-baseline justify-between gap-2 border-b border-line"
              >
                <span className="min-w-0 truncate">
                  {headerOf(entry)}
                  {entry.CombinedParameters && (
                    <span className="ml-1.5 text-ink-2">
                      (combines {entry.CombinedParameters.map((c) => c.ParameterName).join(" × ")})
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-ink-2">
                  {entry.ParameterName}
                  {entry.IsHidden ? " · hidden" : ""}
                </span>
              </div>
            );
          })}
        </div>
      </Section>

      {composed.filters.length > 0 && (
        <Section label="Filters">
          <ul className="grid gap-1 font-mono">
            {composed.filters.map((f, i) => (
              <li key={i} className="flex items-baseline gap-2 border-b border-line py-0.5">
                <span className="truncate">{f.FieldName}</span>
                <span className="text-ink-2">{f.FilterType}</span>
                <span className="font-strong">“{f.Value}”</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

function ComposedRibbon({ fields }: { fields: readonly ComposedField[] }) {
  const bands: { origin: string | null; fields: ComposedField[] }[] = [];
  for (const f of fields) {
    const last = bands.at(-1);
    if (last && last.origin === f.origin) last.fields.push(f);
    else bands.push({ origin: f.origin, fields: [f] });
  }
  return (
    <div className="r2s-ribbon" data-scroll="">
      {bands.map((band, i) => (
        <div
          key={i}
          className="r2s-ribbon-band"
          data-inline={band.origin === null ? "" : undefined}
        >
          <span className="caps text-ink-2">{band.origin ?? "inline"}</span>
          <div className="flex">
            {band.fields.map((f) => (
              <span
                key={`${f.ParameterName}:${f.IsHidden ? "h" : "v"}`}
                className="r2s-ribbon-col"
                data-hidden={f.IsHidden ? "" : undefined}
                data-hint={f.ParameterName}
              >
                {headerOf(f)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function FragmentOutline({ id, texts }: { id: string; texts: StandardsTexts }) {
  const fragName = id.replace(/^_fields\//, "");
  const fields = fragmentFieldsOf(texts, fragName);
  if (!fields) {
    return (
      <Empty story="scope" exit="Switch to JSON to repair Items[].">
        Fragment JSON is invalid.
      </Empty>
    );
  }
  return (
    <div className="grid content-start gap-3">
      <Section label={`$include:${fragName} · ${fields.length} fields`}>
        <ul className="grid gap-1">
          {fields.map((f) => (
            <li
              key={`${f.ParameterName}:${f.IsHidden ? "h" : "v"}`}
              className="flex min-w-0 items-baseline justify-between gap-2 border-b border-line py-1"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-strong">
                  {headerOf(f)}
                  {f.HeaderGroup && <span className="ml-1.5 text-ink-2">[{f.HeaderGroup}]</span>}
                </div>
                {f.CombinedParameters && (
                  <div className="truncate font-mono text-ink-2">
                    combines {f.CombinedParameters.map((p) => p.ParameterName).join(" × ")}
                  </div>
                )}
              </div>
              <span className="shrink-0 font-mono text-ink-2">
                {f.ParameterName}
                {f.IsHidden ? " · hidden" : ""}
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function BatchOutline({
  id,
  texts,
  onSelectItem,
}: {
  id: string;
  texts: StandardsTexts;
  onSelectItem: (id: string) => void;
}) {
  const members = batchScheduleIds(texts, id);
  return (
    <div className="grid content-start gap-2">
      <Section label={`Batch manifest · ${members.length} schedule specs`}>
        <ul className="grid gap-0.5">
          {members.map((memberId, idx) => {
            const spec = scheduleSpecOf(texts, memberId);
            return (
              <li
                key={memberId}
                className="flex min-w-0 items-center justify-between gap-2 border-b border-line py-1"
              >
                <span className="w-6 shrink-0 font-mono text-ink-mute">{idx + 1}</span>
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-strong">{spec?.Name ?? memberId}</span>
                  <span className="ml-1.5 font-mono text-ink-2">{memberId}.json</span>
                </span>
                <Button
                  kind="quiet"
                  nav="forward"
                  label="inspect"
                  onPress={() => onSelectItem(memberId)}
                />
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
}
