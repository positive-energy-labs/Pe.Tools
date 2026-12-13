import { useState } from "react";
import { Code } from "@pe/ui/editor";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "@pe/ui/tactile";
import { Chip } from "@pe/ui/write";
import type { SdkReceipt } from "../fixtures/types.ts";

const quiet = { "data-control": "quiet" } as const;
const framed = { "data-control": "framed" } as const;

export function ReceiptDrawerButton(p: { receipts: readonly SdkReceipt[] }) {
  const [inspectedReceipt, setInspectedReceipt] = useState<string | null>(null);
  const active = p.receipts.find((r) => r.id === inspectedReceipt) ?? p.receipts[0] ?? null;

  return (
    <Drawer side="right" modal>
      <DrawerTrigger {...quiet}>
        Receipts <span className="font-mono text-ink-2">({p.receipts.length})</span>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerTitle>SDK Receipt Tape</DrawerTitle>
        <DrawerDescription>
          Every command, refusal diagnostic, and --plan dry-run recorded this session.
        </DrawerDescription>
        <div className="mt-3 flex flex-col gap-2">
          {p.receipts.map((rcpt) => (
            <button
              key={rcpt.id}
              type="button"
              onClick={() => setInspectedReceipt(rcpt.id)}
              aria-selected={active?.id === rcpt.id}
              className="flex flex-col gap-1 rounded-(--radius) border border-line p-2 text-left hover:bg-(--hover)"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Chip
                    tone={
                      rcpt.status === "ok"
                        ? "done"
                        : rcpt.status === "refused"
                          ? "alarm"
                          : rcpt.status === "plan"
                            ? "caution"
                            : "pea"
                    }
                  >
                    {rcpt.status}
                  </Chip>
                  <span className="font-mono font-strong">{rcpt.command}</span>
                  {rcpt.actor === "pea" && <Chip tone="pea">pea</Chip>}
                </div>
                <span className="font-mono text-ink-2">{rcpt.timestamp}</span>
              </div>
              <span className="text-ink">{rcpt.summary}</span>
              {rcpt.code && (
                <span data-tone="alarm" className="font-mono text-[11px]">
                  {rcpt.code}
                </span>
              )}
            </button>
          ))}

          {active && (
            <div data-ground="page" className="mt-2 rounded-(--radius) border border-line-2 p-2">
              <div className="mb-1 flex items-center justify-between">
                <span className="caps text-ink-2">CLI Equivalent</span>
                <span className="font-mono text-[11px] text-ink-mute">{active.requestId}</span>
              </div>
              <Code code={active.cli} lang="plaintext" head="copy" wrap lines={4} />
              <div className="mt-2">
                <Code code={active.payloadJson} lang="json" title="envelope" lines={14} />
              </div>
            </div>
          )}

          <div className="flex justify-end pt-2">
            <DrawerClose {...framed}>Close</DrawerClose>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
