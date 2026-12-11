/**
 * The one way a failure reads (tray notice card; the ledger row uses the same summary and door):
 * one human line, the one door that fixes it when one exists, and the raw text folded behind
 * Details with copy. The words come from `summarizeFailure` in host-contracts, never from here.
 */
import { routeAddress } from "@pe/host-contracts/agent";
import { summarizeFailure } from "@pe/host-contracts/failure-summary";
import { Code } from "@pe/ui/editor";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button } from "@pe/ui/write";

export function FailureNote({ text, onDoor }: { text: string; onDoor: (href: string) => void }) {
  const { summary, door, detail } = summarizeFailure(text);
  return (
    <div className="flex min-h-0 flex-col items-start gap-1">
      <p>{summary}</p>
      {door && (
        <Button
          label={door.label}
          onPress={() =>
            onDoor(
              `${routeAddress("settings").link({ section: door.section })}${door.hash ? `#${door.hash}` : ""}`,
            )
          }
        />
      )}
      {detail && (
        <details className="min-h-0 w-full">
          <summary className="text-small text-ink-2">Details</summary>
          <div className="max-h-40 overflow-auto">
            <ArtifactFrame>
              <Code
                code={detail}
                lang="plaintext"
                tone="caution"
                wrap
                head="copy"
                copyLabel="Copy the details"
              />
            </ArtifactFrame>
          </div>
        </details>
      )}
    </div>
  );
}
