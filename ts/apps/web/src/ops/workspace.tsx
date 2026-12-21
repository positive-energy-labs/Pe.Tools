import { useEffect, useState } from "react";
import { Code, seedText, stringify } from "@pe/ui/editor";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Chip, Empty, OutcomeLine } from "@pe/ui/write";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { documentKeySchema, type ExecutionTarget } from "@pe/host-contracts/agent";
import { z } from "zod";
import { submitCommand, useCommand } from "#/work/use-command";
import { OpForm, requestOf } from "./form";
import { isMutation, type HostOperationCatalogEntry } from "./manifest";
import { outputRenderers } from "./renderers";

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
  op: string;
  target: ExecutionTarget;
  refusal: string | null;
  onRan: () => void;
}) {
  const [text, setText] = useState("{}"),
    [value, setValue] = useState<Value | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  const read = useCommand(submitCommand);
  const selected = (catalog.operations ?? []).find((entry) => entry.key === op);
  const note = catalog.bridgeCatalogError;

  const Output = value ? outputRenderers[value.op] : undefined;
  useEffect(() => {
    if (selected)
      setText(
        seedText(
          selected.requestSchemaJson,
          selected.requestExamples?.[0]?.json ?? selected.safeDefaultRequestJson ?? undefined,
        ),
      );
    setValue(null);
  }, [selected?.key]);
  return (
    <div className="mx-auto flex w-full max-w-256 flex-col gap-4">
      {note ? <p role="status">{note}</p> : null}
      {selected ? (
        <section className="flex flex-col gap-4">
          <header>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-head">{selected.displayName ?? selected.key}</h1>
              <Chip
                tone={isMutation(selected) ? "caution" : undefined}
                hint={isMutation(selected) ? "changes external state" : "read-only"}
              >
                {selected.effect}
              </Chip>
              <Chip hint="host-declared cost tier">{selected.costTier ?? "unknown cost"}</Chip>
            </div>
            <p className="font-mono text-ink-2">{selected.key}</p>
            <p className="max-w-168">{selected.description}</p>
          </header>
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 className="text-title">Request</h2>
              <span className="flex gap-1">
                {(selected.requestExamples ?? []).map((example) => (
                  <Button
                    kind="quiet"
                    key={example.name}
                    label={example.name}
                    hint={example.description ?? undefined}
                    onPress={() => setText(seedText(selected.requestSchemaJson, example.json))}
                  />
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
          <div className="flex min-h-row items-center gap-2">
            <Button
              label="Run operation read"
              refusal={
                isMutation(selected)
                  ? "Use a semantic command with Plan and Apply for mutations"
                  : refusal
              }
              busy={read.pending}
              onPress={() =>
                void Promise.resolve()
                  .then(() =>
                    read.run({ key: "ops.read" }, target, {
                      op: selected,
                      request: requestOf(text),
                    }),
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
            {failure && <OutcomeLine kind="refused" text={`Read refused: ${failure}`} />}
          </div>
          {value ? (
            <section className="flex flex-col gap-2">
              <h2 className="text-title">
                Result <span className="font-mono text-ink-2">{value.elapsedMs}ms</span>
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
                <ArtifactFrame>
                  <Code code={stringify(value.value)} lang="json" title="response" />
                </ArtifactFrame>
              </details>
            </section>
          ) : null}
        </section>
      ) : (
        <Empty story="scope" exit="choose an operation in the head; a session lists its Revit ops">
          no operation selected
        </Empty>
      )}
    </div>
  );
}
