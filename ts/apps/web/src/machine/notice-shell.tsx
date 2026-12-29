import { useMachine } from "./use-machine";
import { NoticeCard } from "./notice";

export function NoticeShell() {
  return <NoticeCard reading={useMachine()} />;
}
