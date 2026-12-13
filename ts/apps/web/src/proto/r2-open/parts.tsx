/**
 * Shared house-grade instruments for /proto-r2-open:
 * - Plate (year mark), Health, SessionWords, ModeMark
 * - FacetMenu (5-state inline flag picker)
 * - RefusalNote with 1-click Neon C quick-fixes
 * - BlockingModalPanel (Neon D observationId + TTL + focus-safe seat + session see thumbnail)
 * - HoldingsManifest (Neon B borrowed subjects + requesters + zero duplicate `detached` chip)
 * - PeaHandoverPanel (Muse Pivot 3 target-level before/after receipts)
 * - StartRevitPopover, ReceiptPopover, LastReceipt, DocDetail
 */
import { useEffect, useState, type ReactNode } from "react";
import { Code } from "@pe/ui/editor";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Input, OutcomeDetails, Switcher, Textarea } from "@pe/ui/write";
import {
  acquisitionOf,
  docState,
  planeHref,
  sessionArg,
  sessionLabel,
  sourceOf,
  yy,
  type Acquisition,
  type Facet,
  type FlagKey,
  type OpenDoc,
  type QuickFix,
  type Refusal,
  type RevitDialog,
  type Session,
} from "./model.ts";
import { useDesk } from "./store.tsx";

const framed = { "data-control": "framed" } as const;
const quiet = { "data-control": "quiet" } as const;

export const Plate = ({ year, ghost }: { year: number; ghost?: boolean }) => (
  <span className="r2o-plate font-mono" data-r2o-ghost={ghost || undefined}>
    {yy(year)}
  </span>
);

const HEALTH_LABEL: Record<Session["health"], string> = {
  idle: "idle",
  running: "working",
  starting: "starting…",
  dialog: "waiting on a dialog",
  "boot-blocked": "boot blocked",
  stalled: "stalled",
};

export function Health({ s, compact }: { s: Session; compact?: boolean }) {
  const bad = s.health === "dialog" || s.health === "boot-blocked" || s.health === "stalled";
  return (
    <span
      data-tone={bad ? "alarm" : s.health === "running" && s.owner === "pea" ? "pea" : undefined}
      className={bad ? "font-strong" : ""}
    >
      {HEALTH_LABEL[s.health]}
      {!compact && s.op && <span className="text-ink-2"> · {s.op}</span>}
    </span>
  );
}

export function SessionWords({ s }: { s: Session }) {
  return (
    <span className="text-ink-2">
      <span
        className={s.custody === "observed" ? "r2o-dashed" : ""}
        data-tone={s.custody === "foreign" ? "caution" : undefined}
        data-hint={
          s.custody === "observed"
            ? "Started from its icon. Reads work now; the first mutation adopts it."
            : s.custody === "foreign"
              ? s.refusal?.says
              : "pe-revit holds this session’s receipt."
        }
      >
        {s.custody}
      </span>
      {" · "}
      {s.owner === "pea" ? <span data-tone="pea">Pea’s</span> : "yours"}
      {" · "}
      {s.posture}
      {" · "}
      {s.addins === "private" ? "private add-ins" : "all add-ins"}
      {s.payload === "checkout" && " · checkout"}
      {s.reload === "hot" && " · hot reload"}
    </span>
  );
}

export function DocStateWord({ doc }: { doc: OpenDoc }) {
  const s = docState(doc);
  return (
    <span data-tone={s.tone} className={s.bold ? "font-strong" : "text-ink-2"}>
      {s.word}
    </span>
  );
}

/** One facet as an inline popover menu. Refused choices stay visible with their reason. */
export function FacetMenu({
  f,
  onChoose,
  children,
}: {
  f: Facet;
  onChoose: (value: string) => void;
  children?: ReactNode;
}) {
  return (
    <Menu onAction={(value: string) => onChoose(value)}>
      <MenuTrigger className="r2o-slot" data-r2o-state={f.state} data-hint={f.why}>
        {children ?? f.word}
      </MenuTrigger>
      <MenuContent align="start">
        {f.choices.map((c) => (
          <MenuItem
            key={c.value}
            value={c.value}
            disabled={!!c.refusal}
            className="r2o-choice"
            data-r2o-on={c.value === f.value || undefined}
          >
            <span className="font-strong">{c.label}</span>
            <span
              className={c.refusal ? "" : "text-ink-2"}
              data-tone={c.refusal ? "caution" : undefined}
            >
              {c.refusal ?? c.does}
            </span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Refusal strip with 1-click Neon C quick-fixes and expandable SDK detail. */
export function RefusalNote({
  r,
  onQuickFix,
}: {
  r: Refusal;
  onQuickFix?: (fix: QuickFix) => void;
}) {
  return (
    <div className="r2o-refusal" data-tone="caution">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="m-0">
          <span className="font-mono font-strong">{r.code}</span> — {r.says}{" "}
          {r.fix && <span className="text-ink-2">{r.fix}</span>}
        </p>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {r.quickFixes &&
          onQuickFix &&
          r.quickFixes.map((fix) => (
            <Button
              key={fix.label}
              kind="framed"
              label={fix.label}
              onPress={() => onQuickFix(fix)}
            />
          ))}
        <OutcomeDetails detail={`${r.code}${r.detail ? `\n${r.detail}` : ""}`} />
      </div>
    </div>
  );
}

export const Cli = ({ text }: { text: string }) => (
  <div className="r2o-cli">
    <Code code={text} lang="plaintext" head="copy" wrap copyLabel="Copy command" />
  </div>
);

/**
 * Blocking Modal Peek: fuses Fable's `session see` window facsimile with Neon D's observationId,
 * live TTL countdown, hwnd chip, and focus-safe seat readout.
 */
export function BlockingModalPanel({
  session,
  dialog,
  compact,
}: {
  session: Session;
  dialog: RevitDialog;
  compact?: boolean;
}) {
  const desk = useDesk();
  const [showPeek, setShowPeek] = useState(!compact);
  const [remaining, setRemaining] = useState(dialog.ttlSeconds);

  useEffect(() => {
    setRemaining(dialog.ttlSeconds);
    const id = setInterval(() => {
      setRemaining((sec) => (sec > 1 ? sec - 1 : 30));
    }, 1000);
    return () => clearInterval(id);
  }, [dialog.id, dialog.ttlSeconds]);

  return (
    <div
      data-damage=""
      data-ground="artifact"
      className="flex flex-col gap-2 rounded-(--radius) p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span data-tone="alarm" className="caps font-mono">
            {dialog.blocksBoot ? "BOOT BLOCKED" : "BLOCKING MODAL"}
          </span>
          <strong className="truncate">{dialog.title}</strong>
          <Chip tone="alarm">{dialog.hwnd}</Chip>
        </div>
        <Button
          kind="quiet"
          label={showPeek ? "Hide peek" : "Peek window"}
          onPress={() => setShowPeek((v) => !v)}
        />
      </div>

      {/* Observation TTL + Focus-Safe Seat Readout (Neon D) */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-small text-ink-2">
        <span data-tone={remaining <= 8 ? "caution" : undefined}>{remaining}s remaining</span>
        <span>·</span>
        <span>{dialog.observationId}</span>
        <span>·</span>
        <span>seat: {dialog.seatHolder ? `held by ${dialog.seatHolder}` : "free"}</span>
        <span>·</span>
        <span data-tone="done">focus safe</span>
      </div>

      {showPeek && (
        <figure
          data-ground="recess"
          className="m-0 rounded-(--radius) border border-line-2 p-2 font-mono text-small"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-line pb-1 text-ink-2">
            <span className="truncate">{dialog.windowTitle}</span>
            <span className="shrink-0">
              {dialog.dimensions} · {dialog.capturedAt}
            </span>
          </div>
          <div
            data-ground="page"
            className="mx-auto my-1 max-w-md rounded-(--radius) border border-line-2 p-2.5 shadow-(--shadow-raised)"
          >
            <div className="mb-1.5 flex items-center justify-between border-b border-line pb-1 font-sans">
              <span className="font-strong">{dialog.title}</span>
              <span className="font-mono text-ink-mute">×</span>
            </div>
            <p className="m-0 whitespace-pre-line font-sans text-ink-2">{dialog.body}</p>
          </div>
          <figcaption className="mt-1.5 text-ink-2">
            Read via <span className="font-mono">pe-revit session see {sessionArg(session)}</span> ·
            Revit was not brought forward
          </figcaption>
        </figure>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {dialog.buttons.map((b) => (
          <Button
            key={b.id}
            kind={b.role === "primary" && dialog.receiver ? "commit" : "framed"}
            label={`Press “${b.label}”`}
            refusal={
              dialog.receiver
                ? null
                : "Pre-load trust prompt appeared before the SDK loaded. Answer directly in Revit."
            }
            onPress={() => desk.press(session.key, dialog.id, b.label)}
          />
        ))}
        <Button
          kind="quiet"
          label="Dismiss"
          refusal={dialog.receiver ? null : "Nothing can dismiss a pre-load trust prompt remotely."}
          onPress={() => desk.press(session.key, dialog.id, null)}
        />
      </div>
    </div>
  );
}

/**
 * Workshared Holdings Manifest (Neon B + Fable A):
 * `3 unsaved · saved not synced · 2 central Δ · 4 borrowed · 1 requester`
 * plus borrowed subjects table & requester alarm strip.
 */
export function HoldingsManifest({ doc }: { doc: OpenDoc }) {
  const desk = useDesk();
  const h = doc.holdings;

  if (!h) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-(--radius) border border-line px-2.5 py-2">
        <span className="r2o-dashed text-ink-2">
          {doc.isFamily
            ? "Family document — local edit state (no worksharing central)."
            : "Holdings unread (on-demand census)."}
        </span>
        {!doc.isFamily && (
          <Button kind="framed" label="Read holdings" onPress={() => desk.inspect(doc.openId)} />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip tone={h.unsavedChanges ? "caution" : "done"}>
          {h.unsavedChanges === null ? "unsaved ?" : `${h.unsavedChanges} unsaved`}
        </Chip>
        {doc.workshared && doc.persistence !== "detached" && (
          <Chip tone={h.savedNotSynced ? "caution" : undefined}>
            {h.savedNotSynced ? "saved not synced" : "synced"}
          </Chip>
        )}
        {doc.workshared && h.centralChanges !== null && (
          <Chip tone={h.centralChanges > 0 ? "caution" : undefined}>
            {h.centralChanges} central Δ
          </Chip>
        )}
        {doc.workshared && h.borrowed !== null && <Chip>{h.borrowed} borrowed</Chip>}
        {h.requesters.length > 0 && (
          <Chip tone="alarm">
            {h.requesters.length} requester{h.requesters.length === 1 ? "" : "s"}
          </Chip>
        )}
        <span className="ml-auto font-mono text-small text-ink-mute">
          read {h.readAgo}{" "}
          <button type="button" {...quiet} onClick={() => desk.inspect(doc.openId)}>
            refresh
          </button>
        </span>
      </div>

      {h.requesters.length > 0 && (
        <div data-damage="" className="rounded-(--radius) px-2.5 py-1.5">
          {h.requesters.map((r, idx) => (
            <div key={idx} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <strong className="font-mono">{r.who}</strong> requests{" "}
                <span className="font-strong">{r.wants}</span>
              </span>
              <span className="font-mono text-small text-ink-2">{r.requestedAt}</span>
            </div>
          ))}
        </div>
      )}

      {h.worksets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-small text-ink-2">
          <span className="caps">Worksets held</span>
          {h.worksets.map((ws) => (
            <Chip key={ws}>{ws}</Chip>
          ))}
        </div>
      )}

      {h.borrowedSubjects.length > 0 && (
        <div data-ground="recess" className="rounded-(--radius) border border-line">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-2 border-b border-line px-2 py-1 font-mono text-small text-ink-2">
            <span>Borrowed Subject</span>
            <span>Category</span>
            <span>Workset</span>
          </div>
          {h.borrowedSubjects.map((el) => (
            <div
              key={el.id}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-2 border-b border-line px-2 py-1 last:border-b-0"
            >
              <span className="truncate">
                {el.name}
                {el.changedSinceSync && (
                  <span data-tone="caution" className="ml-1 font-mono text-small">
                    Δ
                  </span>
                )}
              </span>
              <span className="text-small text-ink-2">{el.category}</span>
              <span className="font-mono text-small text-ink-2">{el.workset}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Muse Pivot 3: Pea Acquisition Target-Receipt Handover.
 * Displays exact target-level before/after parameter deltas from Pea's isolated working copy.
 */
export function PeaHandoverPanel({ acquisition: acq }: { acquisition: Acquisition }) {
  const desk = useDesk();
  const source = sourceOf(desk.world, acq.source);
  const openDoc = acq.openId ? desk.world.docs.find((d) => d.openId === acq.openId) : undefined;
  const dirty = !!openDoc?.modified;

  return (
    <div className="r2o-acq flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span data-tone="pea" className="caps font-mono">
            PEA WORKING COPY
          </span>
          <span className="font-mono font-strong">{acq.id}</span>
          <Chip tone={acq.state === "handed-over" ? "done" : "pea"}>{acq.state}</Chip>
        </div>
        <span className="font-mono text-small text-ink-2">
          {acq.sourceKind === "aps-cloud-version" ? "immutable APS snapshot" : "isolated byte copy"}
        </span>
      </div>

      <p className="m-0">
        <span className="font-strong">{source?.title ?? acq.source}</span> — {acq.task}
      </p>

      <dl className="r2o-facts text-small">
        <dt className="text-ink-2">baseline</dt>
        <dd className="truncate font-mono" data-hint={acq.baseline}>
          {acq.baseline}
        </dd>
        <dt className="text-ink-2">work copy</dt>
        <dd className="truncate font-mono" data-hint={acq.work}>
          {acq.work}
        </dd>
        <dt className="text-ink-2">target deltas</dt>
        <dd className="font-mono">
          {acq.changes} changed{dirty ? " (not yet handed over)" : " (handover receipt written)"}
        </dd>
        {acq.handover && (
          <>
            <dt className="text-ink-2">result copy</dt>
            <dd className="truncate font-mono" data-hint={acq.handover.result}>
              {acq.handover.result}
            </dd>
          </>
        )}
      </dl>

      {/* Muse Pivot 3: Exact Target-Level Before/After Diffs */}
      {acq.targetDiffs.length > 0 && (
        <div data-ground="recess" className="rounded-(--radius) border border-line">
          <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto_auto] gap-2 border-b border-line px-2 py-1 font-mono text-small text-ink-2">
            <span>Target Subject</span>
            <span>Parameter</span>
            <span>Baseline</span>
            <span>Pea Work</span>
          </div>
          {acq.targetDiffs.map((row) => (
            <div
              key={row.targetId}
              className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto_auto] items-baseline gap-2 border-b border-line px-2 py-1 last:border-b-0"
            >
              <span className="truncate" data-hint={row.targetId}>
                {row.subject}
              </span>
              <span className="truncate text-ink-2">
                {row.parameter} <span className="font-mono text-small">({row.scope})</span>
              </span>
              <span className="font-mono text-small text-ink-2">{row.before}</span>
              <span data-tone="pea" className="font-mono text-small font-strong">
                {row.after}
              </span>
            </div>
          ))}
        </div>
      )}

      {acq.handover?.uncompared.length ? (
        <div className="r2o-refusal text-small" data-tone="caution">
          {acq.handover.uncompared.map((u) => (
            <p key={u} className="m-0">
              Not compared: {u}
            </p>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <Button
          kind="commit"
          label={acq.handover ? "Re-write Handover Receipt" : "Handover (Target Receipt)"}
          hint="Saves result copy beside baseline with target-level diff plan. Never merges or syncs central."
          onPress={() => desk.handover(acq.id)}
        />
        <Button
          kind="framed"
          label="Release copy"
          hint="--unsaved keep: refuses while unhanded changes exist"
          onPress={() => desk.cleanup(acq.id, "keep")}
        />
        {dirty && (
          <Button
            kind="quiet"
            label={`Discard ${acq.changes} & release`}
            onPress={() => desk.cleanup(acq.id, "discard")}
          />
        )}
      </div>
    </div>
  );
}

/** Save / Save As / Human-only Sync with Central popovers + Close verbs. */
export function DocVerbs({ doc, session }: { doc: OpenDoc; session: Session }) {
  const desk = useDesk();
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [outPath, setOutPath] = useState(
    `C:\\Models\\${doc.title.replace(/ \(.*\)$/, "")}_copy.${doc.ext}`,
  );
  const [worksets, setWorksets] = useState<"preserve" | "strip">("preserve");

  const [syncOpen, setSyncOpen] = useState(false);
  const [comment, setComment] = useState("");
  const [release, setRelease] = useState<"none" | "all">("all");

  const foreign =
    session.custody === "foreign" ? (session.refusal?.says ?? "Foreign session") : null;
  const central = doc.workshared && doc.persistence !== "detached";
  const noCentral = !doc.workshared
    ? "Not a workshared model."
    : doc.persistence === "detached"
      ? "A detached copy cannot sync with central."
      : null;
  const unsavedCount = doc.holdings?.unsavedChanges;

  if (foreign && session.refusal) return <RefusalNote r={session.refusal} />;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          kind="framed"
          label="Go to"
          hint="Bring this document forward in Revit."
          pressed={doc.active}
          onPress={() => desk.focus(doc.openId)}
        />
        <Button
          kind="framed"
          label="Save"
          refusal={doc.modified ? null : "Nothing unsaved."}
          onPress={() => desk.save(doc.openId, { kind: "self" })}
        />

        <Popover open={saveAsOpen} onOpenChange={setSaveAsOpen}>
          <PopoverTrigger {...framed}>Save As…</PopoverTrigger>
          <PopoverContent aria-label="Save As" side="bottom" align="start">
            <PopoverTitle>Save As (Create-only)</PopoverTitle>
            <PopoverDescription>
              Never overwrites an existing file. The open document moves to the new path.
            </PopoverDescription>
            <div className="r2o-form mt-2">
              <Input
                aria-label="Destination path"
                value={outPath}
                onChange={(e) => setOutPath(e.target.value)}
                className="font-mono"
              />
              {doc.workshared && (
                <Switcher
                  label="Worksets"
                  value={worksets}
                  onChange={setWorksets}
                  options={[
                    { value: "preserve", label: "Preserve worksets" },
                    { value: "strip", label: "Strip worksets" },
                  ]}
                />
              )}
              <div className="flex justify-end gap-1.5">
                <PopoverClose {...quiet}>Cancel</PopoverClose>
                <Button
                  kind="commit"
                  label="Save As"
                  onPress={() => {
                    desk.save(doc.openId, {
                      kind: "save-as",
                      out: outPath,
                      worksets: doc.workshared ? worksets : undefined,
                    });
                    setSaveAsOpen(false);
                  }}
                />
              </div>
            </div>
          </PopoverContent>
        </Popover>

        {central ? (
          <Popover open={syncOpen} onOpenChange={setSyncOpen}>
            <PopoverTrigger {...framed}>Sync with Central…</PopoverTrigger>
            <PopoverContent aria-label="Synchronize with central" side="bottom" align="start">
              <PopoverTitle>Synchronize with Central</PopoverTitle>
              <PopoverDescription>
                Human-only project act (ADR 0038): Pea cannot invoke synchronize.
              </PopoverDescription>
              <div className="r2o-form mt-2">
                <Textarea
                  aria-label="Sync comment"
                  placeholder="Comment for central history (--comment)"
                  rows={2}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
                <Switcher
                  label="Release ownership"
                  value={release}
                  onChange={setRelease}
                  options={[
                    { value: "all", label: "Release all borrows" },
                    { value: "none", label: "Keep my borrows" },
                  ]}
                />
                <div className="flex justify-end gap-1.5">
                  <PopoverClose {...quiet}>Cancel</PopoverClose>
                  <Button
                    kind="commit"
                    label={release === "all" ? "Sync & Release" : "Synchronize"}
                    onPress={() => {
                      desk.save(doc.openId, { kind: "central", comment, release });
                      setSyncOpen(false);
                    }}
                  />
                </div>
              </div>
            </PopoverContent>
          </Popover>
        ) : (
          <Button kind="framed" label="Sync with Central…" refusal={noCentral} />
        )}

        <Button
          kind="quiet"
          label="Reload latest"
          refusal={noCentral}
          onPress={() => desk.reload(doc.openId)}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-1.5">
        {doc.modified ? (
          <>
            <Button
              kind="framed"
              label="Save & close"
              hint="--unsaved keep"
              onPress={() => desk.close(doc.openId, "keep", central ? "none" : undefined)}
            />
            <Button
              kind="quiet"
              label={`Discard ${unsavedCount ?? "unsaved"} & close`}
              hint="Human-only act (ADR 0052): --unsaved discard"
              onPress={() => desk.close(doc.openId, "discard", central ? "none" : undefined)}
            />
          </>
        ) : (
          <Button
            kind="quiet"
            label="Close"
            onPress={() => desk.close(doc.openId, "keep", central ? "none" : undefined)}
          />
        )}
        {central && !!doc.holdings?.borrowed && (
          <Button
            kind="quiet"
            label={`Close & release ${doc.holdings.borrowed} borrowed`}
            refusal={doc.modified ? "Save or discard unsaved edits first." : null}
            onPress={() => desk.close(doc.openId, "keep", "all")}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Open Document Detail: shows single clean persistence badge (fixing Wave 1 duplicate `detached`
 * chip bug), cross-plane deep links (`/proto-r2-sheet`, `/proto-r2-family`, `/proto-r2-standards`),
 * Holdings Manifest or Pea Target-Receipt Handover, and Document Verbs.
 */
export function DocDetail({
  doc,
  onOpenCockpit,
}: {
  doc: OpenDoc;
  onOpenCockpit?: (sessionKey: string) => void;
}) {
  const { world } = useDesk();
  const session = world.sessions.find((s) => s.key === doc.session);
  const acq = acquisitionOf(world, doc.acquisition);
  if (!session) return null;

  return (
    <div className="r2o-stack">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Plate year={session.year} />
          <span className="text-title font-strong">{doc.title}</span>
          {doc.active && <Chip tone="done">active</Chip>}
          <Chip tone={doc.persistence === "detached" ? "caution" : undefined}>
            {doc.persistence}
          </Chip>
          {doc.workshared && <Chip>workshared</Chip>}
          {doc.isFamily && <Chip>.rfa</Chip>}
        </div>
        <p className="m-0 text-small text-ink-2">
          in <span className="font-strong text-ink">{sessionLabel(session)}</span> · {doc.window}
          {doc.upgradedFrom && (
            <span data-tone="caution"> · upgraded from {doc.upgradedFrom} in memory (unsaved)</span>
          )}
        </p>
        <p className="m-0 truncate font-mono text-small text-ink-2" data-hint={doc.selector}>
          {doc.selector}
        </p>
      </div>

      {/* Cross-Plane Handoff Links carrying ?place= (Muse Option C) */}
      <div
        data-ground="recess"
        className="flex flex-wrap items-center gap-1.5 rounded-(--radius) border border-line px-2 py-1.5"
      >
        <span className="caps text-small text-ink-2">Open in plane</span>
        {doc.isFamily ? (
          <>
            <a
              href={planeHref("family", doc.openId)}
              data-control="commit"
              className="r2o-link-btn"
            >
              Structure (/proto-r2-family) →
            </a>
            <a href={planeHref("sheet", doc.openId)} data-control="framed" className="r2o-link-btn">
              Values (/proto-r2-sheet)
            </a>
          </>
        ) : (
          <>
            <a href={planeHref("sheet", doc.openId)} data-control="commit" className="r2o-link-btn">
              Values (/proto-r2-sheet) →
            </a>
            <a
              href={planeHref("standards", doc.openId)}
              data-control="framed"
              className="r2o-link-btn"
            >
              Standards
            </a>
          </>
        )}
        {onOpenCockpit && (
          <Button
            kind="quiet"
            label={`Engine Cockpit (${sessionLabel(session)})`}
            onPress={() => onOpenCockpit(session.key)}
          />
        )}
      </div>

      {session.dialogs.length > 0 &&
        session.dialogs.map((d) => (
          <BlockingModalPanel key={d.id} session={session} dialog={d} compact />
        ))}

      {acq ? <PeaHandoverPanel acquisition={acq} /> : <HoldingsManifest doc={doc} />}

      <DocVerbs doc={doc} session={session} />

      <Cli text={`pe-revit doc list ${sessionArg(session)} --holdings --doc ${doc.openId}`} />
    </div>
  );
}

/** `+ Start Revit…` popover in the Top Engine Strip. */
export function StartRevitPopover() {
  const desk = useDesk();
  const years = desk.world.installedYears.length ? desk.world.installedYears : [2024, 2025, 2026];
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(String(years.at(-1) ?? 2026));
  const [posture, setPosture] = useState<"foreground" | "background">("foreground");
  const [addinsPick, setAddinsPick] = useState<"private" | "all">("private");
  const [name, setName] = useState("");

  const yearNum = Number(year);
  const privateOk = yearNum === 2026;
  const addins = privateOk ? addinsPick : "all";
  const id =
    name.trim() ||
    `you-${year.slice(-2)}${posture === "background" ? "-bg" : ""}-${desk.world.sessions.length + 1}`;
  const cli = `pe-revit session start --installed --year ${year.slice(-2)} --id ${id}${posture === "background" ? " --background" : ""}${addins === "all" && privateOk ? " --all-addins" : ""}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...framed}>+ Start Revit…</PopoverTrigger>
      <PopoverContent aria-label="Start an empty Revit" side="bottom" align="end">
        <PopoverTitle>Start an empty Revit</PopoverTitle>
        <PopoverDescription>
          Boot a controlled session with explicit year, posture, and add-in isolation.
        </PopoverDescription>
        <div className="r2o-form mt-2">
          <Switcher
            label="Year"
            value={year}
            onChange={setYear}
            options={years.map((y) => ({ value: String(y), label: String(y) }))}
          />
          <Switcher
            label="Posture"
            value={posture}
            onChange={setPosture}
            options={[
              { value: "foreground", label: "Foreground" },
              { value: "background", label: "Background" },
            ]}
          />
          <Switcher
            label="Add-ins"
            value={addins}
            onChange={setAddinsPick}
            options={[
              { value: "private", label: privateOk ? "Private" : "Private (R26 only)" },
              { value: "all", label: "All add-ins" },
            ]}
          />
          <Input
            aria-label="Session id"
            placeholder={id}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="font-mono"
          />
          <Cli text={cli} />
          <div className="flex justify-end gap-1.5">
            <PopoverClose {...quiet}>Cancel</PopoverClose>
            <Button
              kind="commit"
              label={`Start Revit ${year}`}
              onPress={() => {
                desk.start(yearNum, posture, addins, id);
                setOpen(false);
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Compact receipt tape popover accessible from the top rail. */
export function ReceiptPopover() {
  const { world } = useDesk();
  return (
    <Popover>
      <PopoverTrigger {...quiet}>Receipts ({world.tape.length})</PopoverTrigger>
      <PopoverContent aria-label="Command receipt tape" side="bottom" align="end">
        <PopoverTitle>Receipt Tape</PopoverTitle>
        <PopoverDescription>
          Newest first — every command and its exact pe-revit CLI.
        </PopoverDescription>
        {world.tape.length === 0 ? (
          <p className="mt-2 text-small text-ink-2">No commands run in this view yet.</p>
        ) : (
          <ol className="r2o-tape mt-2 max-h-64 overflow-auto">
            {world.tape.slice(0, 20).map((r) => (
              <li key={r.n}>
                <span className="font-mono text-small text-ink-2">{r.at}</span>
                <span
                  data-tone={r.by === "pea" ? "pea" : undefined}
                  className="text-small text-ink-2"
                >
                  {r.by}
                </span>
                <span className="min-w-0">
                  <span data-tone={r.kind === "ok" ? undefined : "caution"}>{r.text}</span>
                  <span
                    className="block truncate font-mono text-small text-ink-2"
                    data-hint={r.cli}
                  >
                    {r.cli}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Fixed bottom status line showing the most recent receipt. */
export function LastReceipt() {
  const { world, mode, census } = useDesk();
  const r = world.tape[0];
  return (
    <footer className="r2o-last" role="status">
      <span className="font-mono text-small text-ink-2">
        {mode === "live"
          ? `live · ${census.hostLabel ?? census.readingState}`
          : "fixture · recorded workstation"}
      </span>
      <span className="text-ink-mute">·</span>
      {r ? (
        <>
          <span className="font-mono text-small text-ink-2">{r.at}</span>
          {r.by === "pea" && (
            <span data-tone="pea" className="text-small font-strong">
              pea
            </span>
          )}
          <span
            data-tone={r.kind === "ok" ? "done" : "caution"}
            className="min-w-0 flex-1 truncate"
            data-hint={r.text}
          >
            {r.text}
          </span>
          <OutcomeDetails detail={r.detail ? `${r.detail}\n\n${r.cli}` : r.cli} />
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-ink-2">
          {world.sessions.length} engine{world.sessions.length === 1 ? "" : "s"} ·{" "}
          {world.docs.length} open doc{world.docs.length === 1 ? "" : "s"} · {world.sources.length}{" "}
          catalog source{world.sources.length === 1 ? "" : "s"}
        </span>
      )}
    </footer>
  );
}

export type QuickFixHandler = (fix: QuickFix, applyFacet: (k: FlagKey, v: string) => void) => void;
