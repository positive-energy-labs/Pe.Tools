import { useEffect, useState } from "react";
import { FactChip } from "@pe/kit/lang/chip";
import { EmptyState } from "@pe/kit/lang/empty";
import { Button } from "@pe/kit/lang/button";
import { Code, stringify } from "@pe/kit/lang/code";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { documentKeySchema, type ExecutionTarget } from "@pe/agent-contracts";
import { z } from "zod";
import { useCommand } from "#/work/use-command";
import { browserWorkPorts } from "#/shell/work-feed-client";
import { OpForm, requestOf, seedJson } from "./form";
import { isMutation, type HostOperationCatalogEntry } from "./manifest";
import { outputRenderers } from "./renderers";

/** What `ops.read` answers: the native read's value with what was asked and how long it took. */
const readValue = z.object({
  op: z.string(),
  request: z.unknown(),
  value: z.unknown(),
  elapsedMs: z.number(),
  document: documentKeySchema.nullable(),
});
type Value = z.infer<typeof readValue>;
export function Operation({
  catalog,
  op,
  target,
  refusal,
  onRan,
}: {
  catalog: { operations?: readonly HostOperationCatalogEntry[]; bridgeCatalogError?: string };
  /** The chosen operation's key, or "" with none chosen. */
  op: string;
  target: ExecutionTarget;
  refusal: string | null;
  onRan: () => void;
}) {
  const [text, setText] = useState("{}"),
    [value, setValue] = useState<Value | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  // `ops.read` is a native read, not a journaled command: the send door picks its transport from the handle.
  const read = useCommand(browserWorkPorts.submit);
  const selected = (catalog.operations ?? []).find((entry) => entry.key === op);
  const note = catalog.bridgeCatalogError;

  const Output = value ? outputRenderers[value.op] : undefined;
  useEffect(() => {
    if (selected)
      setText(
        seedJson(
          selected.requestSchemaJson,
          selected.requestExamples?.[0]?.json ?? selected.safeDefaultRequestJson ?? undefined,
        ),
      );
    setValue(null);
  }, [selected?.key]);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      {/* The band holds the op chooser (OpsRoute); this pane draws no second one. */}
      {note ? <p role="status">{note}</p> : null}
      {selected ? (
        <section className="flex flex-col gap-4">
          <header>
            <div className="flex flex-wrap items-center gap-2">
              <h1>{selected.displayName ?? selected.key}</h1>
              <FactChip
                tone={isMutation(selected) ? "caution" : undefined}
                title={isMutation(selected) ? "changes external state" : "read-only"}
              >
                {selected.effect}
              </FactChip>
              <FactChip title="host-declared cost tier">
                {selected.costTier ?? "unknown cost"}
              </FactChip>
            </div>
            <p>{selected.key}</p>
            <p className="max-w-2xl">{selected.description}</p>
          </header>
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2>Request</h2>
              <span className="flex gap-1">
                {(selected.requestExamples ?? []).map((example) => (
                  <Button
                    kind="quiet"
                    key={example.name}
                    label={example.name}
                    reason={example.description}
                    onClick={() => setText(seedJson(selected.requestSchemaJson, example.json))}
                  >
                    {example.name}
                  </Button>
                ))}
              </span>
            </div>
            <OpForm
              schemaJson={selected.requestSchemaJson}
              text={text}
              onChange={setText}
              target={target}
            />
          </section>
          <Button
            label="Run operation read"
            refusal={
              isMutation(selected)
                ? "Use a semantic command with Plan and Apply for mutations"
                : refusal
            }
            busy={read.pending}
            onClick={() =>
              void Promise.resolve()
                // `requestOf` is the request's only parser: text that is not JSON is refused here.
                .then(() =>
                  read.run({ key: "ops.read" }, target, { op: selected, request: requestOf(text) }),
                )
                .then((outcome) => {
                  if (outcome.kind !== "done")
                    throw Error(
                      outcome.kind === "failed"
                        ? outcome.error
                        : outcome.kind === "held"
                          ? outcome.notice
                          : "This tab stopped waiting for the read",
                    );
                  setValue(readValue.parse(outcome.result));
                  setFailure(null);
                  onRan();
                })
                .catch((error) =>
                  setFailure(error instanceof Error ? error.message : String(error)),
                )
            }
          >
            Run read
          </Button>
          {failure && <OutcomeLine kind="refused" label="Read refused" says={failure} />}
          {value ? (
            <section className="flex flex-col gap-2">
              <h2>
                Result <span className="t-small face-mono text-ink-2">{value.elapsedMs}ms</span>
              </h2>
              {Output ? (
                <NativeObservationScope
                  value={{
                    scope: {
                      document: value.document,
                      source: "native",
                    },
                  }}
                >
                  <Output data={value.value} opKey={value.op} request={value.request} />
                </NativeObservationScope>
              ) : null}
              <details open={!Output}>
                <summary className="cursor-pointer">raw response</summary>
                <Code code={stringify(value.value)} lang="json" />
              </details>
            </section>
          ) : null}
        </section>
      ) : (
        <EmptyState
          story="scope"
          exit="choose an operation in the head; a session lists its Revit ops"
        >
          no operation selected
        </EmptyState>
      )}
    </div>
  );
}
