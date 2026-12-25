import { useState } from "react";
import {
  putBackWords,
  RECEIPTS_STAY,
  type WrittenFanValue,
} from "@pe/ducts-contract/fans/put-back";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Empty, OutcomeLine, ValueDiff, type Outcome } from "@pe/ui/write";

const nameOf = ({ value: { wrote } }: WrittenFanValue) =>
  `${wrote.elementLabel} · #${wrote.elementId}`;
const keyOf = ({ receipt, value: { wrote } }: WrittenFanValue) =>
  `${receipt}:${wrote.uniqueId}:${wrote.parameterId}`;

export function putBackOutcome(value: WrittenFanValue["value"], result: unknown): Outcome {
  const answer = nativeResponseSchema("ducts.put-back").parse((result as { value: unknown }).value)
    .values[0]!;
  return { kind: answer.putBack ? "ok" : "refused", text: putBackWords(value, answer) };
}

export function PutBack({
  list,
  putBack,
}: {
  readonly list: () => Promise<readonly WrittenFanValue[]>;
  readonly putBack: (row: WrittenFanValue) => Promise<Outcome>;
}) {
  const [rows, setRows] = useState<readonly WrittenFanValue[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Readonly<Record<string, Outcome>>>({});
  const open = async () => {
    setRows(null);
    setFailed(null);
    setSaid({});
    try {
      setRows(await list());
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    }
  };
  const press = async (row: WrittenFanValue) => {
    const key = keyOf(row);
    setBusy(key);
    const outcome = await putBack(row);
    setSaid((now) => ({ ...now, [key]: outcome }));
    setBusy(null);
  };
  return (
    <Popover onOpenChange={(next) => void (next && open())}>
      <PopoverTrigger data-control="framed" className="relative">
        Put back
      </PopoverTrigger>
      <PopoverContent aria-label="Put back written values" side="bottom" align="end">
        <div className="grid max-w-md gap-gutter p-gutter">
          {failed ? (
            <OutcomeLine kind="error" text={failed} />
          ) : !rows ? (
            <OutcomeLine kind="busy" text="Reading this computer's receipts" />
          ) : !rows.length ? (
            <Empty story="scope" exit={RECEIPTS_STAY}>
              This computer has no written fan values to put back.
            </Empty>
          ) : (
            <>
              {rows.map((row) => {
                const outcome = said[keyOf(row)];
                return (
                  outcome?.kind === "refused" && (
                    <OutcomeLine
                      key={keyOf(row)}
                      kind="refused"
                      text={`Not put back: ${nameOf(row)} · ${row.value.wrote.parameterName}`}
                      detail={outcome.text}
                    />
                  )
                );
              })}
              <p>A value goes back only if nobody changed it since.</p>
              {rows.map((row) => {
                const key = keyOf(row);
                const { was, wrote } = row.value;
                const outcome = said[key];
                return (
                  <div key={key} data-put-back={wrote.uniqueId} className="grid gap-1">
                    <span className="font-strong">
                      {nameOf(row)} · {wrote.parameterName}
                    </span>
                    {wrote.scope === "type" && (
                      <span data-tone="caution">On the type: changes every fan of this type.</span>
                    )}
                    <span>
                      <ValueDiff from={wrote.displayValue} to={was.displayValue} />
                      <span className="text-ink-2">
                        {" "}
                        · written {new Date(row.at).toLocaleString()}
                      </span>
                    </span>
                    {outcome ? (
                      <span role="status" data-tone={outcome.kind === "ok" ? "done" : "caution"}>
                        {outcome.text}
                      </span>
                    ) : (
                      <span>
                        <Button
                          label={`Put back ${nameOf(row)} ${wrote.parameterName}`}
                          busy={busy !== null}
                          onPress={() => void press(row)}
                        >
                          Put back
                        </Button>
                      </span>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
