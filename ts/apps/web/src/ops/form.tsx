/**
 * The request IS the JSON. The op's C#-owned request schema lints it inline and completes its
 * keys and values; an `x-options` field completes from the same field-options Reading the
 * target document answers. The editor refuses nothing: `requestOf` is the only parser.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import type { DocumentKey, ExecutionTarget } from "@pe/host-contracts/agent";

import { ArtifactFrame } from "@pe/kit/lang/artifact-frame";
import { CodeEditor, jsonTextProblems, type JsonProblem } from "@pe/kit/lang/editor";
import { useFieldOptionsReading, previousOf } from "#/work/host-reading";

export { seedJson } from "@pe/kit/lang/editor";

/** Every `x-options.key` a schema names, in first-seen order. */
function optionKeys(schemaJson: string | undefined): readonly string[] {
  const found = (schemaJson ?? "").matchAll(/"x-options"\s*:\s*\{\s*"key"\s*:\s*"([^"]+)"/g);
  return [...new Set([...found].flatMap(([, key]) => (key ? [key] : [])))];
}

/** One domain's Reading, held for completion. Draws nothing. */
function OptionDomain({
  from,
  name,
  into,
}: {
  from: DocumentKey;
  name: string;
  into: Map<string, readonly string[]>;
}) {
  const read = previousOf(useFieldOptionsReading(from, name));
  if (read)
    into.set(
      name,
      read.items.map((item) => item.value),
    );
  return null;
}

export function OpForm({
  schemaJson,
  text,
  onChange,
  target,
}: {
  schemaJson: string | undefined;
  text: string;
  onChange: (next: string) => void;
  target: ExecutionTarget;
}) {
  const [problems, setProblems] = useState<readonly JsonProblem[]>(() =>
    jsonTextProblems(text, schemaJson),
  );
  const domains = useRef(new Map<string, readonly string[]>()).current;
  const keys = useMemo(() => optionKeys(schemaJson), [schemaJson]);
  const options = useCallback((key: string) => domains.get(key), [domains]);
  // x-options fields sit on document ops; a host or session target reads no options.
  const from = target.kind === "document" ? target.key : null;
  const first = problems[0];
  return (
    <ArtifactFrame
      head={
        <>
          <span className="t-small t-upper text-ink-2">request</span>
          <span className="t-small face-mono text-ink-mute">
            {schemaJson ? "schema" : "no schema"}
          </span>
          <span
            className="ml-auto truncate t-small face-mono"
            data-tone={first ? "alarm" : undefined}
            title={first?.message}
          >
            {first
              ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"} · ${first.path || "/"} ${first.message}`
              : "valid"}
          </span>
        </>
      }
    >
      {from
        ? keys.map((key) => <OptionDomain key={key} from={from} name={key} into={domains} />)
        : null}
      <CodeEditor
        aria-label="Operation request JSON"
        className="max-h-[28rem] min-h-40 overflow-auto"
        value={text}
        schema={schemaJson}
        options={options}
        onChange={onChange}
        onProblems={setProblems}
      />
    </ArtifactFrame>
  );
}

/** What `run` sends: the parsed request; empty text sends none. */
export function requestOf(text: string): unknown {
  return text.trim() ? JSON.parse(text) : undefined;
}
