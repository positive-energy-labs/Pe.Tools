import { Chip } from "@pe/ui/write";

export const PidChip = ({ pid }: { pid: number }) => (
  <Chip hint="process id; the SDK addresses a Revit with no session name by it">pid {pid}</Chip>
);
