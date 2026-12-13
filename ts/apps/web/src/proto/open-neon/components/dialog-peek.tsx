import { useState } from "react";
import { Button, Chip } from "@pe/ui/write";
import type { BlockingDialog, LiveSession } from "../fixtures/types.ts";

export function DialogPeekPanel(p: {
  session: LiveSession;
  dialog: BlockingDialog;
  onPressButton: (sessionId: string, buttonId: string) => void;
  onDismiss: (sessionId: string) => void;
  compact?: boolean;
}) {
  const [showPeek, setShowPeek] = useState(!p.compact);
  const { dialog, session } = p;

  return (
    <div
      data-damage=""
      data-ground="artifact"
      className="flex flex-col gap-2 rounded-(--radius) p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span data-tone="alarm" className="caps font-mono">
            BLOCKING MODAL
          </span>
          <strong className="truncate text-prose">{dialog.title}</strong>
          <Chip tone="alarm">{dialog.hwnd}</Chip>
          <Chip hint="Fresh UIA window observation ID (30s TTL)">{dialog.observationId}</Chip>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-ink-2">{dialog.expiresAtLabel}</span>
          <Button
            kind="quiet"
            label={showPeek ? "Hide window peek" : "Peek window (session see)"}
            onPress={() => setShowPeek((v) => !v)}
          />
        </div>
      </div>

      <p className="text-ink-2">{dialog.body}</p>

      {showPeek && (
        <div
          data-ground="recess"
          className="rounded-(--radius) border border-line-2 p-2 font-mono text-[11px]"
        >
          <div className="mb-1.5 flex items-center justify-between border-b border-line pb-1 text-ink-2">
            <span className="truncate">{dialog.peekSummary.windowTitle}</span>
            <span>
              {dialog.peekSummary.width}×{dialog.peekSummary.height} ·{" "}
              {dialog.peekSummary.capturedAt}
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
            <div className="space-y-1 font-sans text-ink-2">
              {dialog.peekSummary.lines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
            <div className="mt-2.5 flex flex-wrap justify-end gap-1.5 border-t border-line pt-2">
              {dialog.buttons.map((btn) => (
                <Button
                  key={btn.id}
                  kind={btn.role === "primary" ? "commit" : "framed"}
                  label={btn.label}
                  hint={`Press "${btn.label}" via seat lease (focus untouched)`}
                  onPress={() => p.onPressButton(session.id, btn.id)}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {!showPeek &&
            dialog.buttons.map((btn) => (
              <Button
                key={btn.id}
                kind={btn.role === "primary" ? "commit" : "framed"}
                label={`Press "${btn.label}"`}
                onPress={() => p.onPressButton(session.id, btn.id)}
              />
            ))}
          <Button
            kind="quiet"
            label={`Dismiss ${dialog.hwnd}`}
            hint="Close dialog handle under seat lease without stealing foreground focus"
            onPress={() => p.onDismiss(session.id)}
          />
        </div>
        <span className="font-mono text-ink-2">
          seat: {dialog.seatLease ? `held by ${dialog.seatLease.holder}` : "free (auto-lease)"} ·
          focus safe
        </span>
      </div>
    </div>
  );
}
