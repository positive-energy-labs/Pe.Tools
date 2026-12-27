import { useState, type ComponentProps } from "react";
import { PutBackList } from "@pe/ui/parameters";
import { type Written, type WrittenCell } from "@pe/host-contracts/put-back";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { OutcomeLine } from "@pe/ui/write";

export function PutBack<V extends WrittenCell>({
  list,
  ...props
}: Omit<ComponentProps<typeof PutBackList<V>>, "rows"> & {
  list: () => Promise<readonly Written<V>[]>;
}) {
  const [rows, setRows] = useState<readonly Written<V>[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const open = async () => {
    setRows(null);
    setFailed(null);

    try {
      setRows(await list());
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    }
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
          ) : (
            <PutBackList {...props} rows={rows} />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
