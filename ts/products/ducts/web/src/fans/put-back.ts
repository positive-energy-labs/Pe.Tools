import type { WrittenFanValue } from "@pe/ducts/contract/fans/put-back";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { putBackWords } from "@pe/host-contracts/put-back";
import type { Outcome } from "@pe/ui/write";

export function putBackOutcome(value: WrittenFanValue["value"], result: unknown): Outcome {
  const answer = nativeResponseSchema("ducts.put-back").parse((result as { value: unknown }).value)
    .values[0]!;
  return { kind: answer.putBack ? "ok" : "refused", text: putBackWords(value, answer) };
}
