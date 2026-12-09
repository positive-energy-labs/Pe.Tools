import { FactChip } from "@pe/kit/lang/chip";

export function PidChip({ pid, title }: { pid: number; title?: string }) {
  return (
    <FactChip title={title ?? "process id; the SDK addresses a Revit with no session name by it"}>
      pid {pid}
    </FactChip>
  );
}
