import type { Mention } from "@pe/agent-contracts";

export interface ChatDraft {
  text: string;
  /** What the `@Title` tokens in `text` point at; a token deleted from the text drops its mention. */
  mentions: Mention[];
}

export const EMPTY_CHAT_DRAFT: ChatDraft = { text: "", mentions: [] };
