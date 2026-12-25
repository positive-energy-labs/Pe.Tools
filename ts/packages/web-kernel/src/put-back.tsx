import { useState } from "react";
import { RECEIPTS_STAY, type Written, type WrittenCell } from "@pe/host-contracts/put-back";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Empty, OutcomeLine, ValueDiff, type Outcome } from "@pe/ui/write";

const nameOf = ({ value: { wrote } }: Written<WrittenCell>) =>
  `${wrote.elementLabel} · #${wrote.elementId}`;
const keyOf = ({ receipt, value: { wrote } }: Written<WrittenCell>) =>
  `${receipt}:${wrote.uniqueId}:${wrote.parameterId}`;

export function PutBack<V extends WrittenCell>({
  empty,
  reach,
  list,
  putBack,
}: {
  readonly empty: string;
  readonly reach: (value: V) => string | null;
  readonly list: () => Promise<readonly Written<V>[]>;
  readonly putBack: (row: Written<V>) => Promise<Outcome>;
}) {
  const [rows, setRows] = useState<readonly Written<V>[] | null>(null);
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
  const press = async (row: Written<V>) => {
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
              {empty}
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
                const reaches = reach(row.value);
                const outcome = said[key];
                return (
                  <div key={key} data-put-back={wrote.uniqueId} className="grid gap-1">
                    <span className="font-strong">
                      {nameOf(row)} · {wrote.parameterName}
                    </span>
                    {reaches && <span data-tone="caution">{reaches}</span>}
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
