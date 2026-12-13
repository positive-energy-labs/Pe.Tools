import { useState } from "react";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Input, Switcher } from "@pe/ui/write";
import type { LiveSession, OpenDocument, PeaAcquisition } from "../fixtures/types.ts";

const framed = { "data-control": "framed" } as const;
const quiet = { "data-control": "quiet" } as const;

export function SaveSyncPopover(p: {
  session: LiveSession;
  doc: OpenDocument;
  onSave: (
    sessionId: string,
    openId: string,
    to:
      | { kind: "self" }
      | { kind: "save-as"; out: string; worksets: "preserve" | "strip" }
      | { kind: "central"; comment: string; release: "none" | "all" },
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"self" | "save-as" | "central">(
    p.doc.isWorkshared && !p.doc.isDetached ? "central" : "self",
  );
  const [outPath, setOutPath] = useState(
    p.doc.path.startsWith("cld://")
      ? `C:\\Projects\\Exports\\${p.doc.title.replace(/\.rvt$/i, "_copy.rvt")}`
      : p.doc.path.replace(/\.(rvt|rfa)$/i, "_copy.$1"),
  );
  const [worksets, setWorksets] = useState<"preserve" | "strip">("preserve");
  const [comment, setComment] = useState("");
  const [release, setRelease] = useState<"none" | "all">("all");
  const disabled = !p.session.execution.allowed;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...framed} aria-disabled={disabled || undefined}>
        {p.doc.isWorkshared && !p.doc.isDetached ? "Save / Sync ▾" : "Save / Save As ▾"}
      </PopoverTrigger>
      <PopoverContent aria-label={`Save or synchronize ${p.doc.title}`} side="bottom" align="end">
        <PopoverTitle>{p.doc.title}</PopoverTitle>
        <PopoverDescription>
          Explicit save target — central sync and workset choices are never hidden.
        </PopoverDescription>
        <div className="mt-2 flex flex-col gap-2">
          <Switcher
            label="Save destination"
            value={mode}
            options={
              p.doc.isWorkshared && !p.doc.isDetached
                ? ([
                    { value: "self", label: "Save local" },
                    { value: "save-as", label: "Save As" },
                    { value: "central", label: "Sync Central" },
                  ] as const)
                : ([
                    { value: "self", label: "Save in place" },
                    { value: "save-as", label: "Save As copy" },
                  ] as const)
            }
            onChange={setMode}
          />

          {mode === "self" && (
            <p className="text-ink-2">
              {p.doc.persistence === "cloud"
                ? "Writes this machine's cloud cache only; central model is unchanged until Sync."
                : p.doc.persistence === "unsaved-template"
                  ? "Unsaved template document — switch to Save As to assign a path."
                  : "Saves changes directly to disk at the current path."}
            </p>
          )}

          {mode === "save-as" && (
            <div className="flex flex-col gap-1.5">
              <span className="caps text-ink-2">Create-only target path (--out)</span>
              <Input
                aria-label="Save As path"
                value={outPath}
                onChange={(e) => setOutPath(e.target.value)}
                placeholder="C:\Models\Copy.rvt"
              />
              {p.doc.isWorkshared && (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-ink-2">Worksets</span>
                  <Switcher
                    label="Worksets"
                    value={worksets}
                    options={[
                      {
                        value: "preserve",
                        label: "Preserve",
                        hint: "Keep detached central worksets",
                      },
                      { value: "strip", label: "Strip", hint: "Independent non-workshared copy" },
                    ]}
                    onChange={setWorksets}
                  />
                </div>
              )}
            </div>
          )}

          {mode === "central" && (
            <div className="flex flex-col gap-1.5">
              <div
                data-tone="caution"
                data-wash=""
                className="rounded-(--radius) border border-line px-2 py-1"
              >
                Person-held act: publishes local changes to central (ADR 0038).
              </div>
              <Input
                aria-label="Sync comment"
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Sync comment (--comment, optional)"
              />
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-ink-2">Ownership (--release)</span>
                <Switcher
                  label="Release ownership"
                  value={release}
                  options={[
                    { value: "all", label: "Release all" },
                    { value: "none", label: "Keep borrows" },
                  ]}
                  onChange={setRelease}
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-1.5 border-t border-line pt-2">
            <PopoverClose {...quiet}>Cancel</PopoverClose>
            <Button
              kind="commit"
              label={
                mode === "central"
                  ? "Synchronize with Central"
                  : mode === "save-as"
                    ? "Write Save As Copy"
                    : "Save"
              }
              refusal={
                disabled
                  ? (p.session.execution.code ?? "Foreign session")
                  : mode === "self" && p.doc.persistence === "unsaved-template"
                    ? "Unsaved template requires Save As"
                    : mode === "save-as" && !outPath.trim()
                      ? "Enter a destination path"
                      : null
              }
              onPress={() => {
                if (mode === "self") p.onSave(p.session.id, p.doc.openId, { kind: "self" });
                else if (mode === "save-as")
                  p.onSave(p.session.id, p.doc.openId, {
                    kind: "save-as",
                    out: outPath.trim(),
                    worksets,
                  });
                else
                  p.onSave(p.session.id, p.doc.openId, {
                    kind: "central",
                    comment: comment.trim(),
                    release,
                  });
                setOpen(false);
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function CloseDocPopover(p: {
  session: LiveSession;
  doc: OpenDocument;
  onClose: (
    sessionId: string,
    openId: string,
    unsaved: "keep" | "discard",
    release: "none" | "all",
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [unsaved, setUnsaved] = useState<"keep" | "discard">(p.doc.isModified ? "keep" : "discard");
  const [release, setRelease] = useState<"none" | "all">("all");
  const disabled = !p.session.execution.allowed;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...quiet} aria-disabled={disabled || undefined}>
        Close…
      </PopoverTrigger>
      <PopoverContent aria-label={`Close ${p.doc.title}`} side="bottom" align="end">
        <PopoverTitle>Close {p.doc.title}</PopoverTitle>
        <PopoverDescription>
          {p.doc.isModified
            ? "Modified document — unsaved policy has no silent default."
            : "Clean document — choose close policy."}
        </PopoverDescription>
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-2">Unsaved (--unsaved)</span>
            <Switcher
              label="Unsaved changes policy"
              value={unsaved}
              options={[
                { value: "keep", label: "Keep (save)" },
                { value: "discard", label: "Discard" },
              ]}
              onChange={setUnsaved}
            />
          </div>
          {p.doc.isWorkshared && !p.doc.isDetached && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-ink-2">Borrows (--release)</span>
              <Switcher
                label="Release borrows"
                value={release}
                options={[
                  { value: "all", label: "Release all" },
                  { value: "none", label: "Keep" },
                ]}
                onChange={setRelease}
              />
            </div>
          )}
          {p.doc.isModified && unsaved === "discard" && (
            <div data-damage="" className="rounded-(--radius) px-2 py-1">
              Discarding will permanently drop unsaved edits in this Revit memory.
            </div>
          )}
          <div className="flex justify-end gap-1.5 border-t border-line pt-2">
            <PopoverClose {...quiet}>Cancel</PopoverClose>
            <Button
              kind="commit"
              label={
                unsaved === "discard" && p.doc.isModified ? "Discard & Close" : "Close Document"
              }
              refusal={disabled ? (p.session.execution.code ?? "Foreign session") : null}
              onPress={() => {
                p.onClose(p.session.id, p.doc.openId, unsaved, release);
                setOpen(false);
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function StopResetPopover(p: {
  session: LiveSession;
  mode: "stop" | "reset";
  onReset: (
    sessionId: string,
    unsaved: "keep" | "discard",
    release: "none" | "all",
    restart: boolean,
  ) => void;
  onStop: (sessionId: string, unsaved: "keep" | "discard", force: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [unsaved, setUnsaved] = useState<"keep" | "discard">("keep");
  const [release, setRelease] = useState<"none" | "all">("all");
  const [extra, setExtra] = useState(false);
  const disabled = !p.session.execution.allowed;
  const modifiedCount = p.session.documents.filter((d) => d.isModified).length;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        {...(p.mode === "stop" ? quiet : framed)}
        aria-disabled={disabled || undefined}
      >
        {p.mode === "stop" ? "Stop…" : "Reset…"}
      </PopoverTrigger>
      <PopoverContent
        aria-label={`${p.mode === "stop" ? "Stop" : "Reset"} ${p.session.displayName}`}
        side="bottom"
        align="end"
      >
        <PopoverTitle>
          {p.mode === "stop" ? "Stop session" : "Reset stuck session"} · {p.session.displayName}
        </PopoverTitle>
        <PopoverDescription>
          {modifiedCount > 0
            ? `${modifiedCount} modified doc(s) open — choose keep or discard explicitly.`
            : `${p.session.documents.length} open doc(s), none modified.`}
        </PopoverDescription>
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-2">--unsaved</span>
            <Switcher
              label="Unsaved policy"
              value={unsaved}
              options={[
                { value: "keep", label: "Keep (save)" },
                { value: "discard", label: "Discard" },
              ]}
              onChange={setUnsaved}
            />
          </div>
          {p.mode === "reset" && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-ink-2">--release</span>
              <Switcher
                label="Release borrows"
                value={release}
                options={[
                  { value: "all", label: "All" },
                  { value: "none", label: "None" },
                ]}
                onChange={setRelease}
              />
            </div>
          )}
          <label className="flex items-center gap-2 text-ink-2">
            <input type="checkbox" checked={extra} onChange={(e) => setExtra(e.target.checked)} />
            {p.mode === "stop"
              ? "--force (terminate verified PID if normal close fails)"
              : "--restart (restart Revit and reopen saved docs)"}
          </label>
          {p.session.dialog && unsaved === "keep" && p.mode === "stop" && (
            <div data-damage="" className="rounded-(--radius) px-2 py-1">
              Active modal blocks Stop under keep — use Reset or answer modal first.
            </div>
          )}
          <div className="flex justify-end gap-1.5 border-t border-line pt-2">
            <PopoverClose {...quiet}>Cancel</PopoverClose>
            <Button
              kind="commit"
              label={p.mode === "stop" ? `Stop PID ${p.session.pid}` : "Run Reset"}
              refusal={disabled ? (p.session.execution.code ?? "Foreign session") : null}
              onPress={() => {
                if (p.mode === "stop") p.onStop(p.session.id, unsaved, extra);
                else p.onReset(p.session.id, unsaved, release, extra);
                setOpen(false);
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function HoldingsSummary(p: { doc: OpenDocument }) {
  const h = p.doc.holdings;
  if (!h) {
    return (
      <p className="font-mono text-ink-2">
        {p.doc.isFamily ? "Local family document (no worksharing holdings)." : "Holdings unread."}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip tone={h.unsavedEdits > 0 ? "caution" : "done"}>{h.unsavedEdits} unsaved</Chip>
        <Chip tone={h.savedNotSynced ? "caution" : undefined}>
          {h.savedNotSynced ? "saved · not synced" : "synced"}
        </Chip>
        <Chip tone={h.centralChangesSinceSync > 0 ? "caution" : undefined}>
          {h.centralChangesSinceSync} central Δ
        </Chip>
        <Chip>{h.borrowedElements.length} borrowed</Chip>
        {h.requesters.length > 0 && <Chip tone="alarm">{h.requesters.length} requester</Chip>}
        <span className="ml-auto font-mono text-ink-mute">obs {h.observedAt}</span>
      </div>

      {h.requesters.length > 0 && (
        <div data-damage="" className="rounded-(--radius) px-2 py-1">
          {h.requesters.map((r, i) => (
            <div key={i} className="flex items-center justify-between gap-2">
              <span>
                <strong>{r.user}</strong> requests{" "}
                <span className="font-mono">{r.elementName}</span>
              </span>
              <span className="font-mono text-ink-2">{r.requestedAt}</span>
            </div>
          ))}
        </div>
      )}

      {h.borrowedElements.length > 0 && (
        <div data-ground="recess" className="rounded-(--radius) border border-line">
          <div className="grid grid-cols-[1fr_auto_auto] gap-2 border-b border-line px-2 py-1 font-mono text-[11px] text-ink-2">
            <span>Borrowed Subject</span>
            <span>Category</span>
            <span>Workset</span>
          </div>
          {h.borrowedElements.map((el) => (
            <div
              key={el.id}
              className="grid grid-cols-[1fr_auto_auto] gap-2 border-b border-line px-2 py-1 last:border-b-0"
            >
              <span className="truncate">{el.name}</span>
              <span className="text-ink-2">{el.category}</span>
              <span className="font-mono text-ink-2">{el.workset}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PeaAcquisitionCard(p: {
  acquisition: PeaAcquisition;
  onHandover: (id: string) => void;
  onCleanup: (id: string, unsaved: "keep" | "discard") => void;
}) {
  const { acquisition: acq } = p;
  const [cleanupMode, setCleanupMode] = useState<"keep" | "discard">("keep");

  return (
    <div
      data-ground="artifact"
      className="flex flex-col gap-2 rounded-(--radius) border border-line-2 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span data-tone="pea" className="caps font-mono">
            PEA ACQUISITION
          </span>
          <strong className="font-mono">{acq.id}</strong>
          <Chip tone={acq.status === "handed-over" ? "done" : "pea"}>{acq.status}</Chip>
        </div>
        <span className="font-mono text-ink-2">
          {acq.sourceKind === "aps-cloud-version" ? "immutable APS version" : "local byte copy"}
        </span>
      </div>

      <p className="text-ink">{acq.workSummary}</p>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-[11px] text-ink-2">
        <dt>Baseline</dt>
        <dd className="truncate text-ink">{acq.baselinePath}</dd>
        <dt>Work copy</dt>
        <dd className="truncate text-ink">{acq.workCopyPath}</dd>
        <dt>Result path</dt>
        <dd className="truncate text-ink">{acq.resultPath}</dd>
        {acq.cloudVersionUrn && (
          <>
            <dt>APS URN</dt>
            <dd className="truncate">{acq.cloudVersionUrn}</dd>
          </>
        )}
      </dl>

      {acq.diffPreview.length > 0 && (
        <div data-ground="recess" className="rounded-(--radius) border border-line">
          <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-2 border-b border-line px-2 py-1 font-mono text-[11px] text-ink-2">
            <span>Subject</span>
            <span>Parameter</span>
            <span>Baseline</span>
            <span>Pea Work</span>
          </div>
          {acq.diffPreview.map((row, i) => (
            <div
              key={i}
              className="grid grid-cols-[1fr_1fr_auto_auto] gap-2 border-b border-line px-2 py-1 font-mono text-[11px] last:border-b-0"
            >
              <span className="truncate font-sans">{row.subject}</span>
              <span className="truncate font-sans text-ink-2">{row.field}</span>
              <span className="text-ink-2">{row.before}</span>
              <span data-tone="pea" className="font-strong">
                {row.after}
              </span>
            </div>
          ))}
        </div>
      )}

      {acq.uncomparedNotes.length > 0 && (
        <ul className="list-disc pl-4 text-ink-2">
          {acq.uncomparedNotes.map((note, i) => (
            <li key={i}>{note}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
        <Button
          kind="commit"
          label={
            acq.status === "handed-over" ? "Re-write Handover Diff" : "Handover (Result + Diff)"
          }
          hint="Writes result copy & diff plan against baseline; never syncs or overwrites central"
          onPress={() => p.onHandover(acq.id)}
        />
        <div className="flex items-center gap-1.5">
          <Switcher
            label="Cleanup policy"
            value={cleanupMode}
            options={[
              { value: "keep", label: "Keep handed" },
              { value: "discard", label: "Discard" },
            ]}
            onChange={setCleanupMode}
          />
          <Button
            kind="framed"
            label="Cleanup"
            hint="Close doc, stop Pea Revit, purge temp work copy; keeps handover result & baseline"
            onPress={() => p.onCleanup(acq.id, cleanupMode)}
          />
        </div>
      </div>
    </div>
  );
}
