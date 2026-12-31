import { LOSS_RULES } from "./loss-rules.ts";
export const TABLE_IDS: readonly string[] = [
  ...new Set(
    LOSS_RULES.flatMap((rule) => [
      rule.table,
      ...rule.options,
      ...(rule.fallback ? [rule.fallback] : []),
    ]),
  ),
].sort();
